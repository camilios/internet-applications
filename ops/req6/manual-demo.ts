import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline"
import { check, containers, docker, getJson, http, parallel, pause, run, upstream, writeEvidence, type Counts } from "../acceptance.ts"
import { checkout, fixture, inboxCounts, prepareInventory } from "../req5/interview.ts"

const PROJECT = "ecommerce-req6"
const API = "http://127.0.0.1:8016"
const GRAFANA = "http://127.0.0.1:3006"
const PROMETHEUS = "http://127.0.0.1:9096"
const MAILPIT = "http://127.0.0.1:8026"
const LOAD_SIZE = 500
const LOAD_BATCH_SIZE = 10
const LOAD_BATCH_DELAY_MS = 2_000
const ORDER_LIMIT = 60

interface Service {
  id: string
  name: string
  service: string
  state: string
}

interface Order {
  id: number
  correlation_id: string
}

interface Alert {
  time: string
  alert: string
  status: "firing" | "resolved"
}

async function serviceStates(): Promise<Service[]> {
  const format = '{{.ID}}|{{.Names}}|{{.Label "com.docker.compose.service"}}|{{.State}}|{{.Status}}'
  const rows = await docker(["ps", "-a", "--filter", "label=com.docker.compose.project=" + PROJECT, "--format", format])
  return rows ? rows.split(/\r?\n/).map((row) => {
    const [id, name, service, state, status] = row.split("|")
    const health = status.match(/\((healthy|unhealthy|health: starting)\)$/)?.[1]
    const exitCode = status.match(/^Exited \((\d+)\)/)?.[1]
    const detail = health ?? exitCode
    return { id, name, service, state: detail ? state + " (" + detail + ")" : state }
  }).sort((a, b) => a.name.localeCompare(b.name)) : []
}

async function readHttp(url: string) {
  try {
    const response = await http(url, { timeout: 3_000 })
    return { status: String(response.status), replica: response.status === 200 ? upstream(response.headers) : "" }
  } catch {
    return { status: "unreachable", replica: "" }
  }
}

async function readMetrics() {
  const query = 'up{job=~"gateway|rabbitmq"} or rabbitmq_queue_messages_ready{queue=~"orders[.]email|orders[.]email[.]dlq"}'
  const endpoint = PROMETHEUS + "/api/v1/query?" + new URLSearchParams({ query })
  try {
    const { data } = await getJson<{ data: { result: { metric: { job?: string; queue?: string }; value: [number, string] }[] } }>(endpoint, 3_000)
    const targets = Object.fromEntries(data.result.filter(({ metric }) => !metric.queue)
      .map(({ metric, value }) => [metric.job, Number(value[1])]))
    const emailQueue = data.result.find(({ metric }) => metric.queue === "orders.email")
    const dlq = data.result.find(({ metric }) => metric.queue === "orders.email.dlq")
    return {
      prometheus: "reachable", targets,
      email_queue_ready: targets.rabbitmq === 1 && emailQueue ? Number(emailQueue.value[1]) : null,
      email_dlq_ready: targets.rabbitmq === 1 && dlq ? Number(dlq.value[1]) : null,
    }
  } catch {
    return { prometheus: "unreachable", targets: null, email_queue_ready: null, email_dlq_ready: null }
  }
}

async function deliveredAlerts(id: string, since: string): Promise<Alert[]> {
  const logs = await docker(["logs", "--since", since, id])
  const alerts: Alert[] = []
  for (const line of logs.split(/\r?\n/)) {
    if (!line.includes("Alert notification")) continue
    try {
      const event = JSON.parse(line) as Partial<Alert> & { message?: string }
      if (event.message === "Alert notification" && typeof event.time === "string" &&
          (event.alert === "OrderEmailQueueHigh" || event.alert === "HttpErrorsHigh") &&
          (event.status === "firing" || event.status === "resolved")) {
        alerts.push({ time: event.time, alert: event.alert, status: event.status })
      }
    } catch { /* Other output from the exporter is unrelated to alert delivery. */ }
  }
  return alerts
}

async function prepareOrders(runId: string) {
  const [gateway] = await containers(PROJECT, "gateway", 1)
  const [mailpit] = await containers(PROJECT, "mailpit", 1)
  check(await docker(["port", gateway.id, "80/tcp"]) === "127.0.0.1:8016" &&
    await docker(["port", mailpit.id, "8025/tcp"]) === "127.0.0.1:8026", "Unexpected demo port mapping")
  const workers = await containers(PROJECT, "email-worker", 3)
  const settings = await Promise.all(workers.map(({ id }) => fixture(id, runId, "mailer")))
  check(settings.every(Boolean), "Demo orders require local Mailpit delivery")
  const [api] = await containers(PROJECT, "api", 3)
  const [inventory] = await containers(PROJECT, "inventory-service", 1)
  const customer = await fixture(api.id, runId, "setup")
  await prepareInventory(inventory.id, customer.product, ORDER_LIMIT)
  return customer
}

async function main() {
  check(process.argv.length === 2, "Usage: node ops/req6/manual-demo.ts")
  const started = Date.now()
  const since = new Date(started).toISOString()
  const initialServices = await serviceStates()
  check(initialServices.length > 0, "Start the ecommerce-req6 stack first")
  const runId = randomUUID()
  const recipient = runId + "@example.invalid"
  const orders: Order[] = []
  let orderAttempts = 0
  let orderTask: Promise<void> | undefined
  let customer: Awaited<ReturnType<typeof prepareOrders>> | undefined
  try {
    console.log("Preparing the local order fixture. Wait for READY before injecting a failure.")
    customer = await prepareOrders(runId)
  } catch (error) {
    console.log("Order fixture unavailable:", (error as Error).message)
  }

  const exit = new AbortController()
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  const finish = () => terminal.close()
  terminal.on("close", () => exit.abort())
  terminal.on("SIGINT", finish)
  process.once("SIGINT", finish)
  terminal.on("line", (input) => {
    const command = input.trim().toLowerCase()
    if (!command || command === "finish") {
      terminal.close()
      return
    }
    if (command !== "orders") {
      console.log("Commands: orders, finish (or Enter)")
      return
    }
    if (orderTask) {
      console.log("An order batch is still running.")
      return
    }
    if (!customer || orderAttempts + 6 > ORDER_LIMIT) {
      console.log("Order batch unavailable. Start a new demo with all services ready for a fresh fixture.")
      return
    }
    const { product, token } = customer
    orderTask = (async () => {
      for (let index = 0; index < 6 && !exit.signal.aborted; index++) {
        orderAttempts++
        const correlationId = randomUUID()
        try {
          const id = await checkout(API, product, token, correlationId)
          orders.push({ id, correlation_id: correlationId })
          console.log("Order HTTP 201:", id, "correlation_id:", correlationId)
        } catch (error) {
          console.log("Order attempt failed:", (error as Error).message)
        }
      }
    })().finally(() => { orderTask = undefined })
  })

  console.log("READY | The 500-request load is active. Inject a failure at any point in terminal 2.")
  console.log("Terminal 1: orders sends six demo orders. finish, Enter or Ctrl+C saves the report.")
  const load = { attempted: 0, responses: {} as Counts, replicas: {} as Counts }
  const probes = { attempted: 0, responses: {} as Counts, replicas: {} as Counts }
  const alerts = new Map<string, Alert>()
  const observations: { time: string; load_requests_completed: number; snapshot: object }[] = []
  let previousSnapshot = ""

  function record(totals: typeof load, result: Awaited<ReturnType<typeof readHttp>>) {
    totals.attempted++
    totals.responses[result.status] = (totals.responses[result.status] ?? 0) + 1
    if (result.replica) totals.replicas[result.replica] = (totals.replicas[result.replica] ?? 0) + 1
  }

  async function waitForNextSample(ms: number) {
    try {
      await pause(ms, undefined, { signal: exit.signal })
    } catch (error) {
      if (!exit.signal.aborted) throw error
    }
  }

  async function sendTraffic() {
    while (!exit.signal.aborted && load.attempted < LOAD_SIZE) {
      const batchSize = Math.min(LOAD_BATCH_SIZE, LOAD_SIZE - load.attempted)
      await parallel(batchSize, LOAD_BATCH_SIZE, async () => record(load, await readHttp(API + "/up")))
      if (exit.signal.aborted) return
      if (load.attempted === LOAD_BATCH_SIZE || load.attempted % 50 === 0 || load.attempted === LOAD_SIZE) {
        console.log("Load:", load.attempted + "/" + LOAD_SIZE, load.responses, load.replicas)
      }
      if (load.attempted < LOAD_SIZE) {
        await waitForNextSample(LOAD_BATCH_DELAY_MS)
      }
    }
    if (exit.signal.aborted) return
    console.log("Load complete. Live probes continue until you finish.")
    let previous = ""
    while (!exit.signal.aborted) {
      const result = await readHttp(API + "/up")
      record(probes, result)
      if (result.status !== previous) {
        console.log("GET /up:", result.status)
        previous = result.status
      }
      await waitForNextSample(500)
    }
  }

  async function watchServices() {
    while (!exit.signal.aborted) {
      const [services, grafana, mailpit, metrics, inbox] = await Promise.all([
        serviceStates().catch(() => null),
        readHttp(GRAFANA + "/api/health"),
        readHttp(MAILPIT + "/"),
        readMetrics(),
        orders.length ? inboxCounts(MAILPIT, recipient).catch(() => null) : Promise.resolve(null),
      ])
      const exporter = services?.find(({ service }) => service === "http-metrics")
      if (exporter) {
        for (const alert of await deliveredAlerts(exporter.id, since).catch(() => [])) {
          const key = JSON.stringify(alert)
          if (!alerts.has(key)) console.log("ALERT:", alert.time, alert.alert, alert.status)
          alerts.set(key, alert)
        }
      }
      const snapshot = {
        services: services && Object.fromEntries(services.map(({ name, state }) => [name, state])),
        grafana_http: grafana.status, mailpit_http: mailpit.status, ...metrics,
        smtp_copies_by_order: inbox,
      }
      const serialized = JSON.stringify(snapshot)
      if (serialized !== previousSnapshot) {
        const loadProgress = load.attempted
        observations.push({ time: new Date().toISOString(), load_requests_completed: loadProgress, snapshot })
        console.log("OBSERVED [" + loadProgress + "/" + LOAD_SIZE + "]:", serialized)
        previousSnapshot = serialized
      }
      await waitForNextSample(4_000)
    }
  }

  try {
    await Promise.all([sendTraffic(), watchServices()])
  } finally {
    finish()
    process.off("SIGINT", finish)
  }
  await orderTask
  const ended = Date.now()
  const path = writeEvidence("req6-manual-evidence.json", {
    started_utc: since, finished_utc: new Date(ended).toISOString(), load, probes,
    alerts: [...alerts.values()], orders, order_attempts: orderAttempts, observations,
    dashboard_url: GRAFANA + "/d/req6-orders/orders?from=" + started + "&to=" + ended,
  })
  console.log("Manual observation saved:", path)
}

if (import.meta.main) run(main)
