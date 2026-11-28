import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { check, containers, countBy, docker, http, json, parallel, run, sameSet, until, upstream, writeEvidence,
  type Container } from "../acceptance.ts"

export const PROJECT = "ecommerce-req5"
export const BASE = "http://127.0.0.1:8015"

const probeCode = readFileSync(new URL("./probe.php", import.meta.url), "utf8")

export function health(path = "/up", token?: string, method = "GET") {
  return http(BASE + path, { method, timeout: 15_000, headers: token ? { Authorization: "Bearer " + token } : {} })
}

export function upstreamIp(headers: Awaited<ReturnType<typeof health>>["headers"]): string {
  return upstream(headers).split(":")[0]
}

export async function edgeAddresses(apis: Container[]): Promise<Record<string, string>> {
  const format = '{{(index .NetworkSettings.Networks "ecommerce-req5_edge").IPAddress}}'
  const peers = Object.fromEntries(await Promise.all(apis.map(async (api) =>
    [await docker(["inspect", "-f", format, api.id]), api.name] as const)))
  check(Object.keys(peers).length === apis.length && !("" in peers), "Missing distinct edge IPs")
  return peers
}

export async function startHealthy(id: string): Promise<void> {
  await docker(["start", id])
  await until(async () => (await docker(["inspect", "-f", "{{.State.Health.Status}}", id])) === "healthy",
    90, "Restored API unhealthy")
}

export async function sample(count: number, peers: Record<string, string>, options: {
  path?: string
  token?: string
  expected?: number
  user?: number
  concurrency?: number
} = {}) {
  const { path = "/up", token, expected = 200, user, concurrency = 12 } = options
  const counts = countBy(await parallel(count, concurrency, async () => {
    const response = await health(path, token)
    const ip = upstreamIp(response.headers)
    check(response.status === expected && peers[ip], path + ": HTTP " + response.status + " via " + ip + "; expected " + expected + " via " + Object.values(peers).join(", "))
    if (user !== undefined) {
      const parsed = json<{ data?: { id: number }; id?: number }>(response.body, path)
      check((parsed.data?.id ?? parsed.id) === user, "Different customer returned by /api/me")
    }
    return peers[ip]
  }))
  check(sameSet(new Set(Object.keys(counts)), new Set(Object.values(peers))), path + " did not reach all expected replicas: " + JSON.stringify(counts))
  return counts
}

export async function waitForReplicas(peers: Record<string, string>) {
  await until(async () => {
    const observed = await parallel(9, 1, async () => {
      const response = await health()
      return response.status === 200 ? upstreamIp(response.headers) : ""
    })
    return sameSet(new Set(observed), new Set(Object.keys(peers)))
  }, 30, "API did not rejoin Nginx")
}

export async function workerEvents(id: string, since: string, events: Set<string>): Promise<string[]> {
  const logs = await docker(["logs", "--since", since, id])
  return [...logs.matchAll(/Order email processed.*?"event_id"\s*:\s*"([0-9a-f-]+)"/g)]
    .map((match) => match[1]).filter((event) => events.has(event))
}

async function main() {
  const apis = await containers(PROJECT, "api", 3)
  const workers = await containers(PROJECT, "email-worker", 3)
  const [gateway] = await containers(PROJECT, "gateway", 1)
  const [broker] = await containers(PROJECT, "rabbitmq", 1)
  const first = apis[0]
  const peers = await edgeAddresses(apis)
  check(await docker(["port", gateway.id, "80/tcp"]) === "127.0.0.1:8015", "Unexpected gateway binding")
  const alive = Object.fromEntries(Object.entries(peers).filter(([, name]) => name !== first.name))
  const since = new Date().toISOString()
  const runId = randomUUID()
  async function probe<T>(id: string, action: string): Promise<T> {
    const raw = await docker(["exec", "-i", "-e", "REQ5_ACTION=" + action, "-e", "REQ5_RUN=" + runId, id, "php"], probeCode)
    return json<T>(raw, "Fixture " + action)
  }

  const services = { api: first, "email-worker": workers[0], gateway, rabbitmq: broker }
  const images = Object.fromEntries(await Promise.all(Object.entries(services).map(async ([service, container]) =>
    [service, await docker(["inspect", "-f", "{{.Config.Image}}", container.id])] as const)))
  const beforeStop = await sample(500, peers)
  console.log("500 GET /up:", beforeStop)
  const catalog = await sample(6, peers, { path: "/api/categories", concurrency: 1 })
  await probe(first.id, "write")
  let states: Record<string, { local_log: boolean; public_file: boolean; redis: boolean }>
  try {
    states = Object.fromEntries(await Promise.all(apis.map(async (api) =>
      [api.name, await probe<typeof states[string]>(api.id, "read")] as const)))
    check(Object.entries(states).every(([name, state]) =>
      state.local_log === (name === first.name) && state.public_file && state.redis), "Shared/local state mismatch")
  } finally {
    await probe(first.id, "remove-markers")
  }

  const user = await probe<{ token: string; id: number }>(first.id, "user")
  const customerOptions = { path: "/api/me", token: user.token, user: user.id, concurrency: 1 }
  const customerBefore = await sample(6, peers, customerOptions)
  let duringStop, customerDuring
  try {
    await docker(["stop", "-t", "3", first.id])
    check(await docker(["inspect", "-f", "{{.State.Running}}", first.id]) === "false", "Selected API did not stop")
    duringStop = await sample(120, alive)
    customerDuring = await sample(6, alive, customerOptions)
    console.log("120 GET /up with one stopped:", duringStop)
  } finally {
    await startHealthy(first.id)
  }

  const restored = await edgeAddresses(apis)
  await waitForReplicas(restored)
  const afterRestart = await sample(30, restored)
  check((await health("/api/logout", user.token, "POST")).status === 200, "Logout failed")
  const revoked = await sample(6, restored, { path: "/api/me", token: user.token, expected: 401, concurrency: 1 })

  const survivor = apis[1].id
  const events = new Set(await probe<string[]>(survivor, "enqueue"))
  check(events.size === 150, "Wrong number of distinct fixture events")
  await until(async () => sameSet(new Set(await probe<string[]>(survivor, "delivered")), events),
    140, "Not all 150 events recorded mock delivery")
  const workerLogs = await Promise.all(workers.map((worker) => workerEvents(worker.id, since, events)))
  const counts = countBy(workerLogs.flat())
  check(sameSet(new Set(Object.keys(counts)), events) && Object.values(counts).every((count) => count === 1)
    && workerLogs.every((logs) => logs.length > 0), "Worker logs do not show each event once with all three participating")
  const jobsPerWorker = Object.fromEntries(workers.map((worker, index) => [worker.name, workerLogs[index].length]))
  const path = writeEvidence("req5-evidence.json", {
    started_utc: since, run: runId, health_path: "GET /up", concurrent_clients: 12,
    gateway_version: await docker(["exec", gateway.id, "nginx", "-v"]), images,
    before_stop_500: beforeStop, catalog_before_stop: catalog, state_written_on: first.name, state_visibility: states,
    same_customer_before_stop: customerBefore, stopped_api: first.name, while_stopped_120: duringStop,
    same_customer_while_stopped: customerDuring, after_restart: afterRestart, revoked_token_401: revoked,
    worker_queue: "orders.email", unique_mock_deliveries: Object.keys(counts).length, jobs_per_worker: jobsPerWorker,
  })
  console.log("150 deliveries:", jobsPerWorker, "\nPASS:", path)
}

if (import.meta.main) run(main)
