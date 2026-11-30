import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { check, containers, countBy, docker, getJson, http, json, parallel, pause, run, sameCounts, sameSet, sum, until,
  writeEvidence, type Container, type Counts } from "../acceptance.ts"
import { BASE, PROJECT, edgeAddresses, health, sample, upstreamIp, waitForReplicas, workerEvents } from "./verify.ts"

const ORDERS = 24
const INBOX = "http://127.0.0.1:8025"
const fixtureCode = readFileSync(new URL("./interview-fixture.php", import.meta.url), "utf8")

interface FixtureResults {
  mailer: boolean
  setup: { product: number; token: string }
  events: Record<string, string>
  replay: string
}

export async function fixture<Action extends keyof FixtureResults>(id: string, runId: string, action: Action): Promise<FixtureResults[Action]> {
  const result = await docker(["exec", "-i", "-e", "REQ5_INTERVIEW_RUN=" + runId,
    "-e", "REQ5_INTERVIEW_ACTION=" + action, id, "php"], fixtureCode)
  return json<FixtureResults[Action]>(result, "Interview fixture " + action)
}

export async function prepareInventory(id: string, product: number, quantity = ORDERS): Promise<void> {
  // Add stock for this run without overwriting existing reservations.
  const script = [
    "const mysql = require('mysql2/promise');",
    "const { config } = require('/app/dist/config.js');",
    "(async () => {",
    "  if (config.db.host !== 'inventory-mysql' || config.db.database !== 'inventory_db') throw Error('Wrong inventory');",
    "  const db = await mysql.createConnection(config.db);",
    "  const [product, stock] = process.argv.slice(2).map(Number);",
    "  try { await db.execute('INSERT INTO inventory_items(product_id,total_quantity,reserved_quantity) VALUES(?,?,0) ON DUPLICATE KEY UPDATE total_quantity=total_quantity+?', [product, stock, stock]); }",
    "  finally { await db.end(); }",
    "})().catch(() => { process.exitCode = 1; });",
  ].join("\n")
  await docker(["exec", "-i", id, "node", "-", String(product), String(quantity)], script)
}

export async function checkout(base: string, product: number, token: string, correlationId?: string): Promise<number> {
  const response = await http(base + "/api/orders", {
    data: { items: [{ product_id: product, quantity: 1 }] },
    headers: {
      Authorization: "Bearer " + token, "Idempotency-Key": randomUUID(),
      ...(correlationId ? { "X-Correlation-ID": correlationId } : {}),
    },
    timeout: 35_000,
  })
  check(response.status === 201, "Checkout HTTP " + response.status)
  check(!correlationId || response.headers["x-correlation-id"] === correlationId, "Checkout correlation header did not match")
  return json<{ data: { id: number } }>(response.body, "Checkout").data.id
}

export async function inboxCounts(inbox: string, recipient: string): Promise<Counts> {
  const search = new URLSearchParams({ query: "to:" + recipient, limit: "100" })
  const box = await getJson<{ messages: { ID: string; To: { Address: string }[]; Subject: string }[] }>(
    inbox + "/api/v1/search?" + search, 8_000)
  // Count mailbox entries by internal ID. Duplicate deliveries may share an SMTP Message-ID.
  const ids = new Set<string>()
  const orders: number[] = []
  for (const message of box.messages) {
    if (!message.To.some((entry) => entry.Address === recipient)) continue
    check(!ids.has(message.ID), "Mailbox returned the same entry twice")
    ids.add(message.ID)
    const match = /^Order #(\d+) confirmation$/.exec(message.Subject)
    check(match, "Unexpected email to the run-specific recipient")
    orders.push(Number(match[1]))
  }
  return countBy(orders)
}

async function sampleAfterRestore(apis: Container[]) {
  const peers = await edgeAddresses(apis)
  await waitForReplicas(peers)
  return sample(12, peers, { concurrency: 1 })
}

async function stoppedReplicas(apis: Container[]) {
  const names = await docker(["inspect", "-f", "{{.Name}} {{.State.Status}}", ...apis.map((api) => api.id)])
  const states = new Set(names.split(/\r?\n/))
  return apis.filter((api) => states.has("/" + api.name + " exited"))
}

async function liveLoad(apis: Container[], peers: Record<string, string>, stopCount: number) {
  const started = performance.now()
  const replicas = { before: {} as Counts, transition: {} as Counts, down: {} as Counts }
  const failures: string[] = []
  const fullOutage = stopCount === apis.length
  const gatewayOutages = { before: 0, transition: 0, down: 0 }
  let completed = 0

  async function batch(count: number, phase: keyof typeof replicas, delay = 0) {
    await parallel(count, 12, async () => {
      if (delay) await pause(delay)
      try {
        const response = await health()
        const raw = response.headers["x-req5-upstream"] ?? "(missing)"
        const replica = peers[upstreamIp(response.headers)]
        const servedBy = response.status === 200 ? (replica ?? "unknown upstream") : "no successful API response"
        console.log(++completed + "/500 [" + phase + "] HTTP " + response.status + " | X-Req5-Upstream: " + raw + " | " + servedBy)
        if (response.status === 200 && replica) {
          replicas[phase][replica] = (replicas[phase][replica] ?? 0) + 1
        } else {
          failures.push(response.status === 200 ? "unknown upstream" : "HTTP " + response.status)
          if ([502, 503, 504].includes(response.status)) gatewayOutages[phase]++
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "connection failure"
        failures.push(reason)
        console.log(++completed + "/500 [" + phase + "] " + reason + " | no response headers")
      }
    })
  }

  await batch(100, "before")
  check(sameSet(new Set(Object.keys(replicas.before)), new Set(Object.values(peers))), "Expected all three replicas before the manual stop")
  console.log("STOP NOW: in terminal 2, stop " + stopCount + " of " + apis.map((api) => api.name).join(", ") + ". Keep them stopped until START NOW.")
  let stopped: Container[] = []
  while (stopped.length < stopCount && completed < 440) {
    // Pace these requests to give the presenter time to switch terminals.
    await batch(Math.min(24, 440 - completed), "transition", 2_000)
    stopped = await stoppedReplicas(apis)
    check(stopped.length <= stopCount, "More replicas were stopped than requested")
    if (stopped.length < stopCount && completed < 440) console.log("STOP NOW: observed " + stopped.length + " of " + stopCount + " stopped.")
  }
  check(stopped.length === stopCount, "Requested stop count not observed by request 440")
  const confirmed = (performance.now() - started) / 1_000
  const stoppedNames = new Set(stopped.map((api) => api.name))
  const downRequests = 500 - completed
  console.log("Docker confirmed " + [...stoppedNames].join(", ") + " stopped. Sending the remaining requests.")
  await batch(downRequests, "down")
  const stillStopped = await stoppedReplicas(apis)
  check(sameSet(stoppedNames, new Set(stillStopped.map((api) => api.name))), "Keep the selected replicas stopped until START NOW")
  const survivors = Object.fromEntries(Object.entries(peers).filter(([, name]) => !stoppedNames.has(name)))
  check(sameSet(new Set(Object.keys(replicas.down)), new Set(Object.values(survivors))), "Successful down-phase responses must cover exactly the surviving APIs")
  if (fullOutage) check(gatewayOutages.down === downRequests, "Expected a gateway 502/503/504 on every request while all APIs were stopped")
  check(!failures.includes("unknown upstream"), "A successful response did not identify a known API replica in X-Req5-Upstream")
  const expectedOutages = fullOutage ? gatewayOutages.transition + gatewayOutages.down : 0
  const stats = { attempted: completed, http_200: completed - failures.length, errors: countBy(failures),
    error_percent: 100 * failures.length / completed, replicas, stop_target: stopped.length === 1 ? stopped[0].name : null,
    stop_targets: [...stoppedNames], down_requests: downRequests, down_gateway_5xx: gatewayOutages.down,
    expected_outage_responses: expectedOutages, unexpected_errors: failures.length - expectedOutages, stop_confirmed_s: confirmed,
    elapsed_s: (performance.now() - started) / 1_000 }
  console.log("500 requests / 12 clients:", JSON.stringify(stats))
  check(stats.unexpected_errors <= 2, "More than 2 unexpected errors in 500 requests")
  const categories = fullOutage ? {} : await sample(6, survivors, { path: "/api/categories", concurrency: 1 })
  return { stats, stopped, categories }
}

async function main() {
  const args = process.argv.slice(2)
  check(args.length === 0 || (args.length === 2 && args[0] === "--stop-count" && /^[123]$/.test(args[1])),
    "Usage: node ops/req5/interview.ts [--stop-count 1|2|3]")
  const stopCount = Number(args[1] ?? 1)
  const apis = await containers(PROJECT, "api", 3)
  const workers = await containers(PROJECT, "email-worker", 3)
  const [gateway] = await containers(PROJECT, "gateway", 1)
  const [mailbox] = await containers(PROJECT, "mailpit", 1)
  const [inventory] = await containers(PROJECT, "inventory-service", 1)
  check(await docker(["port", gateway.id, "80/tcp"]) === "127.0.0.1:8015"
    && await docker(["port", mailbox.id, "8025/tcp"]) === "127.0.0.1:8025", "Unexpected local port mapping")

  const runId = randomUUID()
  const recipient = runId + "@example.invalid"
  check((await Promise.all(workers.map((worker) => fixture(worker.id, runId, "mailer")))).every((local) => local === true),
    "Workers must point only to the local SMTP inbox")

  const [first] = apis
  const initial = await edgeAddresses(apis)
  const distribution = await sample(9, initial, { concurrency: 1 })
  console.log("Initial header distribution:", distribution)
  const { stats: load, stopped, categories } = await liveLoad(apis, initial, stopCount)
  console.log("START NOW: in terminal 2, run docker start " + stopped.map((api) => api.name).join(" "))
  await until(async () => {
    const states = await docker(["inspect", "-f", "{{.State.Health.Status}} {{.State.Running}}", ...stopped.map((api) => api.id)])
    const lines = states.split(/\r?\n/)
    return lines.length === stopped.length && lines.every((line) => line === "healthy true")
  }, 300, "Waiting for all manually restarted replicas to become healthy")
  const restored = await sampleAfterRestore(apis)
  console.log("All three replicas are serving again:", restored)

  const user = await fixture(first.id, runId, "setup")
  await prepareInventory(inventory.id, user.product)
  const since = new Date().toISOString()
  const orders = await parallel(ORDERS, 3, () => checkout(BASE, user.product, user.token))
  const expected = countBy(orders)
  check(Object.keys(expected).length === ORDERS, "Duplicated order ID in HTTP responses")
  const mapping = await fixture(first.id, runId, "events")
  check(sameSet(new Set(Object.keys(mapping).map(Number)), new Set(orders)), "Missing outbox event for a checkout")
  const events = new Set(Object.values(mapping))
  check(events.size === orders.length, "Duplicate outbox event identity")
  await until(async () => sameCounts(await inboxCounts(INBOX, recipient), expected), 90, "SMTP inbox did not receive exactly one copy per order")

  const readLogs = () => Promise.all(workers.map((worker) => workerEvents(worker.id, since, events)))
  const unique = countBy(events)
  const logs = await until(async () => {
    const logs = await readLogs()
    return sameCounts(countBy(logs.flat()), unique) ? logs : false
  }, 30, "Worker logs did not confirm each original checkout once")
  check(logs.every((events) => events.length > 0), "Not all 3 workers participated in the original batch")

  const replay = await fixture(first.id, runId, "replay")
  const target = countBy([...events, replay])
  await until(async () => sameCounts(countBy((await readLogs()).flat()), target), 45, "Explicit redelivery was not handled")
  const actual = await inboxCounts(INBOX, recipient)
  check(sameCounts(actual, expected), "Redelivery produced duplicate SMTP mail")

  const jobs = Object.fromEntries(workers.map((worker, index) => [worker.name, logs[index].length]))
  const path = writeEvidence("req5-interview-evidence.json", {
    run: runId, utc: since, url: BASE, before: distribution, load, after_restore: restored,
    initial_ip_to_container: initial, manual_stop_catalog_responses: categories,
    http_201_orders: orders.length, worker_queue: "orders.email", initial_worker_jobs: jobs,
    smtp_inbox: INBOX, test_recipient: recipient, distinct_mailbox_entries: sum(actual),
    orders: orders.toSorted((left, right) => left - right).map((id) => ({
      id, event_id: mapping[id], worker: workers[logs.findIndex((entries) => entries.includes(mapping[id]))].name,
      received_copies: actual[id],
    })),
    replayed_event: replay, processed_again: true, extra_mail_after_replay: 0,
  })
  console.log("Orders / SMTP copies:", orders.length, sum(actual), "worker jobs:", jobs, "duplicates after replay: 0", "\nPASS:", path)
}

if (import.meta.main) run(main)
