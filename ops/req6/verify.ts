import { randomUUID } from "node:crypto"
import { check, containers, countBy, docker, getJson, http, json, parallel, pause, run, sameSet, sum, until, upstream,
  writeEvidence, type Container } from "../acceptance.ts"
import { checkout, fixture, inboxCounts, prepareInventory } from "../req5/interview.ts"

const PROJECT = "ecommerce-req6"
const BASE = "http://127.0.0.1:8016"
const PROMETHEUS = "http://127.0.0.1:9096"
const GRAFANA = "http://127.0.0.1:3006"
const INBOX = "http://127.0.0.1:8026"
const QUEUE_ALERT = "OrderEmailQueueHigh"
const ERROR_ALERT = "HttpErrorsHigh"

interface Point {
  metric: Record<string, string>
  value: [number, string]
}

interface QueryResult {
  data: { result: Point[] }
}

async function query(expression: string, endpoint = PROMETHEUS + "/api/v1/query") {
  const result = await getJson<QueryResult>(endpoint + "?" + new URLSearchParams({ query: expression }))
  return result.data.result
}

async function notified(alert: string, state: "firing" | "resolved") {
  const [point] = await query('order_alert_notifications_total{alert="' + alert + '",status="' + state + '"}')
  return Number(point?.value[1] ?? 0)
}

async function monitoring() {
  await until(async () => (await http(GRAFANA + "/api/health")).status === 200, 120, "Grafana startup")
  await until(async () => (await http(PROMETHEUS + "/-/ready")).status === 200, 120, "Prometheus startup")
  const { dashboard } = await getJson<{ dashboard: { title: string; panels: unknown[] } }>(GRAFANA + "/api/dashboards/uid/req6-orders")
  const targets = await until(async () => {
    const points = await query('up{job=~"gateway|rabbitmq"} == 1')
    return points.length === 2 ? points : false
  }, 120, "Both Prometheus targets did not become healthy")
  const rules = await getJson<{ data: { groups: { rules: { name: string }[] }[] } }>(
    GRAFANA + "/api/prometheus/grafana/api/v1/rules")
  const names = new Set(rules.data.groups.flatMap((group) => group.rules.map((rule) => rule.name)))
  check(names.has(QUEUE_ALERT) && names.has(ERROR_ALERT), "Expected both provisioned rules")
  return { dashboard: dashboard.title, panels: dashboard.panels.length,
    targets: targets.map((point) => point.metric.job), rules: [...names].sort() }
}

async function totals() {
  return Object.fromEntries((await query('sum by(replica) (order_http_requests_total{status="200",replica!="gateway"})'))
    .map((point) => [point.metric.replica, Number(point.value[1])]))
}

async function readReplica() {
  const response = await http(BASE + "/up")
  check(response.status === 200, "Load request returned HTTP " + response.status)
  const address = upstream(response.headers)
  check(address.endsWith(":8000"), "Missing API address on a successful response")
  return address.slice(0, -5)
}

async function load() {
  const initial = await totals()
  const warmup = countBy(await parallel(9, 1, readReplica))
  check(Object.keys(warmup).length === 3, "Warmup did not reach three API replicas")
  const before = await until(async () => {
    const current = await totals()
    return Object.entries(warmup).every(([ip, n]) => (current[ip] ?? 0) >= (initial[ip] ?? 0) + n) ? current : false
  }, 120, "Replica counters did not capture warmup")

  const client = []
  let grafanaDuringLoad: Record<string, number> = {}
  for (let remaining = 500; remaining > 0; remaining -= 25) {
    client.push(...await parallel(25, 10, readReplica))
    if (remaining === 275) {
      const points = await query("sum by (replica) (order_http_requests_total)",
        GRAFANA + "/api/datasources/proxy/uid/req6-prom/api/v1/query")
      grafanaDuringLoad = Object.fromEntries(points.map((point) => [point.metric.replica, Number(point.value[1])]))
      check(Object.keys(warmup).every((ip) => ip in grafanaDuringLoad), "Grafana did not return all three replica series during load")
    }
    await pause(450)
  }
  const counts = countBy(client)
  check(sum(counts) === 500 && sameSet(new Set(Object.keys(counts)), new Set(Object.keys(warmup))), "Expected 500 successful load requests")
  const measured = await until(async () => {
    const current = await totals()
    const delta = Object.fromEntries(Object.keys(counts).map((ip) => [ip, (current[ip] ?? 0) - before[ip]]))
    return Object.entries(counts).every(([ip, n]) => delta[ip] >= n) ? delta : false
  }, 120, "Prometheus did not capture the load by replica")
  const points = await until(async () => {
    const result = await query("histogram_quantile(0.95,sum by(le)(rate(order_http_duration_seconds_bucket[1m])))")
    return result.length > 0 && result
  }, 120, "No response-time histogram")
  const p95 = Number(points[0].value[1])
  check(Number.isFinite(p95) && p95 >= 0, "No finite latency sample")
  console.log("Load shown on Grafana:", measured)
  return { grafana_during_load: grafanaDuringLoad, client_http_200: counts, load_200_by_replica: measured, p95_seconds: p95 }
}

interface TraceRow {
  service: string
  time: string
  message: string
  correlation_id: string
  order_id?: number
  event_id?: string
}

async function readTrace(services: [string, Container[]][], since: string, correlationId: string, order: number, sensitive: string[]) {
  const required = ["HTTP request started", "Inventory RPC finished", "HTTP request finished", "Outbox publication confirmed",
    "Order confirmation accepted by delivery transport", "Order email processed"]
  return until(async () => {
    const matches: TraceRow[] = []
    for (const [service, replicas] of services) {
      for (const replica of replicas) {
        const logs = await docker(["logs", "--since", since, replica.id])
        check(!sensitive.some((value) => logs.includes(value)), "Sensitive value found in " + service + " logs")
        for (const line of logs.split(/\r?\n/)) {
          if (!line.includes(correlationId)) continue
          const row = json<Omit<TraceRow, "service"> & { service?: string }>(line, service + " log")
          if (row.correlation_id === correlationId) matches.push({ ...row, service: row.service ?? service })
        }
      }
    }
    if (!required.every((message) => matches.some((row) => row.message === message))) return false
    const events = matches.filter((row) => ["Outbox publication confirmed", "Order email processed"].includes(row.message))
    check(new Set(events.map((row) => row.event_id)).size === 1 && events.every((row) => row.event_id && row.order_id === order),
      "Trace reached a different order or event")
    return matches.sort((left, right) => Date.parse(left.time) - Date.parse(right.time) || left.time.localeCompare(right.time))
  }, 120, "Incomplete correlation across services", 2_000)
}

async function main() {
  if (process.argv[2] === "--monitoring-only" && process.argv.length === 3) {
    console.log(JSON.stringify(await monitoring(), null, 2))
    return
  }
  check(process.argv.length === 2, "Usage: node ops/req6/verify.ts [--monitoring-only]")
  const monitored = await monitoring()
  await until(async () => (await http(BASE + "/up")).status === 200, 120, "Gateway and Laravel startup")
  const apis = await containers(PROJECT, "api", 3)
  const workers = await containers(PROJECT, "email-worker", 3)
  const inventory = await containers(PROJECT, "inventory-service", 1)
  const publisher = await containers(PROJECT, "outbox-publisher", 1)
  const [gateway] = await containers(PROJECT, "gateway", 1)
  await containers(PROJECT, "grafana", 1)
  const [mailpit] = await containers(PROJECT, "mailpit", 1)
  check(await docker(["port", gateway.id, "80/tcp"]) === "127.0.0.1:8016"
    && await docker(["port", mailpit.id, "8025/tcp"]) === "127.0.0.1:8026", "Unexpected local port mapping")

  const started = new Date()
  const since = started.toISOString()
  const runId = randomUUID()
  check((await Promise.all(workers.map((worker) => fixture(worker.id, runId, "mailer")))).every((local) => local === true),
    "This demonstration requires local Mailpit delivery")
  const user = await fixture(apis[0].id, runId, "setup")
  await prepareInventory(inventory[0].id, user.product)
  const correlationId = randomUUID()
  const marker = "req6-test-" + runId
  // Deliberate synthetic leakage test. Keep the real test token and the marker out of output.
  await http(BASE + "/api/login?probe=" + marker, {
    data: { email: "req6@example.invalid", password: marker },
    headers: { Authorization: "Bearer " + marker, Cookie: "probe=" + marker, "X-Correlation-ID": marker },
  })
  const measured = await load()
  const [queueFiring, errorFiring, queueResolved, errorResolved] = await Promise.all([
    notified(QUEUE_ALERT, "firing"), notified(ERROR_ALERT, "firing"), notified(QUEUE_ALERT, "resolved"), notified(ERROR_ALERT, "resolved"),
  ])
  const workerIds = workers.map(({ id }) => id)
  let order: number, queueReady: number
  try {
    await docker(["stop", "-t", "4", ...workerIds])
    order = await checkout(BASE, user.product, user.token, correlationId)
    for (let index = 0; index < 5; index++) await checkout(BASE, user.product, user.token, randomUUID())
    const ready = await until(async () => {
      const [point] = await query('rabbitmq_queue_messages_ready{queue="orders.email"} >= 6')
      return point
    }, 120, "Six waiting emails did not appear")
    queueReady = Number(ready.value[1])
    await until(async () => await notified(QUEUE_ALERT, "firing") > queueFiring, 120, "Queue alert not delivered")
    console.log("Queue alert delivered; ready messages:", queueReady)
  } finally {
    await docker(["start", ...workerIds])
  }

  const sensitive = [marker, user.token]
  const trace = await readTrace([["api", apis], ["inventory-service", inventory], ["outbox-publisher", publisher],
    ["email-worker", workers]], since, correlationId, order, sensitive)
  const gatewayLogs = await docker(["logs", "--since", since, gateway.id])
  check(!sensitive.some((value) => gatewayLogs.includes(value)), "Sensitive value found in gateway log")
  const inbox = await inboxCounts(INBOX, runId + "@example.invalid")
  check(inbox[order] === 1, "Expected exactly one confirmation for the traced order")
  console.log("Traced order", order, "from HTTP through inventory and SMTP:", correlationId)

  let errors = 0
  const apiIds = apis.map(({ id }) => id)
  try {
    await docker(["stop", "-t", "2", ...apiIds])
    const deadline = performance.now() + 100_000
    while (performance.now() < deadline && await notified(ERROR_ALERT, "firing") <= errorFiring) {
      if ((await http(BASE + "/up")).status >= 500) errors++
      await pause(400)
    }
    check(errors >= 3 && await notified(ERROR_ALERT, "firing") > errorFiring, "HTTP error alert did not reach its receiver")
    console.log("HTTP error alert delivered; observed 5xx:", errors)
  } finally {
    await docker(["start", ...apiIds])
  }
  await until(async () => (await http(BASE + "/up")).status === 200, 120, "API recovery")
  await until(async () => await notified(QUEUE_ALERT, "resolved") > queueResolved && await notified(ERROR_ALERT, "resolved") > errorResolved,
    150, "Both recovery notifications did not arrive")
  const path = writeEvidence("req6-evidence.json", {
    started_utc: since, monitoring: monitored, correlation_id: correlationId, ...measured, order_id: order,
    queue_ready: queueReady, trace, smtp_copies_for_order: 1, observed_http_5xx: errors,
    delivered_alerts: [QUEUE_ALERT, ERROR_ALERT], recovered_alerts: [QUEUE_ALERT, ERROR_ALERT], secret_probe: "absent from checked logs",
    dashboard_url: GRAFANA + "/d/req6-orders/orders?from=" + started.getTime() + "&to=" + Date.now(),
  })
  console.log("PASS", path, "correlation_id", correlationId)
}

if (import.meta.main) run(main)
