import { execFile, spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { join, resolve } from "node:path"
import { setTimeout as pause } from "node:timers/promises"

export const ROOT = resolve(import.meta.dirname, "..")
export { pause }

const useWsl = process.platform === "win32"
  && (spawnSync("docker", ["--version"], { windowsHide: true }).error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"

export interface Container {
  id: string
  name: string
}

export async function docker(args: string[], input?: string): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile(useWsl ? "wsl.exe" : "docker", useWsl ? ["-d", "Ubuntu", "--", "docker", ...args] : args,
      { cwd: ROOT, encoding: "utf8", timeout: 100_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        // The fixtures and logs can contain tokens. Keep raw process output off the error path.
        if (error) reject(new Error("Docker command failed: " + args[0] + " (" + (error.code ?? error.signal ?? "unknown") + ")"))
        else resolveOutput((args[0] === "logs" || args.at(-1) === "-v" ? stdout + "\n" + stderr : stdout).trim())
      })
    child.stdin?.on("error", () => { /* execFile reports process failure. */ })
    child.stdin?.end(input)
  })
}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export async function containers(project: string, service: string, count: number): Promise<Container[]> {
  const result = await docker(["ps", "-q", "--filter", "label=com.docker.compose.project=" + project,
    "--filter", "label=com.docker.compose.service=" + service])
  const ids = result ? result.split(/\r?\n/) : []
  check(ids.length === count, "Expected " + count + " running " + project + "/" + service + " containers, found " + ids.length)
  const format = '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}} {{.Name}}'
  const found = await Promise.all(ids.map(async (id) => {
    const [actualProject, actualService, running, name] = (await docker(["inspect", "-f", format, id])).split(/\s+/)
    check(actualProject === project && actualService === service && running === "true", "Container outside the isolated test")
    return { id, name: name.replace(/^\//, "") }
  }))
  return found.sort((left, right) => left.name.localeCompare(right.name))
}

class HttpConnectionError extends Error {}

export interface HttpResult {
  status: number
  headers: import("node:http").IncomingHttpHeaders
  body: string
}

export function http(url: string, options: {
  method?: string
  headers?: Record<string, string>
  data?: unknown
  timeout?: number
} = {}): Promise<HttpResult> {
  const target = new URL(url)
  check(target.protocol === "http:" && target.hostname === "127.0.0.1", "Acceptance HTTP must stay on loopback")
  const body = options.data === undefined ? undefined : JSON.stringify(options.data)
  const headers = { Accept: "application/json", ...options.headers,
    ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) }) }
  return new Promise((resolveResponse, reject) => {
    const fail = (error: Error) => reject(new HttpConnectionError(target.host + target.pathname + ": " + error.message))
    const client = request(target, { method: options.method ?? (body === undefined ? "GET" : "POST"), headers, agent: false }, (response) => {
      let text = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => { text += chunk })
      response.on("error", fail)
      response.on("end", () => resolveResponse({ status: response.statusCode ?? 0, headers: response.headers, body: text }))
    })
    client.on("error", fail)
    client.setTimeout(options.timeout ?? 20_000, () => client.destroy(new Error("request timed out")))
    client.end(body)
  })
}

export function json<T>(text: string, description: string): T {
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(description + " did not return valid JSON")
  }
}

export async function getJson<T>(url: string, timeout?: number): Promise<T> {
  const result = await http(url, { timeout })
  check(result.status === 200, "HTTP " + result.status + " on " + new URL(url).pathname)
  return json<T>(result.body, new URL(url).pathname)
}

export async function until<T>(test: () => T | false | undefined | Promise<T | false | undefined>,
  seconds: number, description: string, interval = 1_000): Promise<T> {
  const end = performance.now() + seconds * 1_000
  let connectionError: HttpConnectionError | undefined
  while (performance.now() < end) {
    try {
      const result = await test()
      if (result) return result
    } catch (error) {
      if (!(error instanceof HttpConnectionError)) throw error
      connectionError = error
    }
    await pause(interval)
  }
  throw new Error(description + (connectionError ? " (" + connectionError.message + ")" : ""))
}

export async function parallel<T>(count: number, concurrency: number, action: (index: number) => Promise<T>): Promise<T[]> {
  const results = new Array<T>(count)
  let next = 0
  const workers = Array.from({ length: Math.min(count, concurrency) }, async () => {
    while (next < count) {
      const index = next++
      results[index] = await action(index)
    }
  })
  const settled = await Promise.allSettled(workers)
  const failure = settled.find((result) => result.status === "rejected")
  if (failure?.status === "rejected") throw failure.reason
  return results
}

export type Counts = Record<string, number>
export function countBy(values: Iterable<string | number>): Counts {
  const counts: Counts = {}
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1
  return counts
}

export function sum(counts: Counts): number {
  return Object.values(counts).reduce((total, value) => total + value, 0)
}

export function sameCounts(left: Counts, right: Counts): boolean {
  return Object.keys(left).length === Object.keys(right).length
    && Object.entries(left).every(([key, value]) => right[key] === value)
}

export function sameSet<T>(left: Set<T>, right: Set<T>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value))
}

export function upstream(headers: HttpResult["headers"]): string {
  const value = headers["x-req5-upstream"]
  return (typeof value === "string" ? value : "").split(" : ").at(-1)!.split(",").at(-1)!.trim()
}

export function writeEvidence(filename: string, report: object): string {
  const directory = resolve(ROOT, process.env.ACCEPTANCE_REPORT_DIR ?? "docs")
  mkdirSync(directory, { recursive: true })
  const path = join(directory, filename)
  writeFileSync(path, JSON.stringify(report, null, 2) + "\n", "utf8")
  return path
}

export function run(main: () => Promise<void>): void {
  void main().catch((error: unknown) => {
    console.error("FAIL:", error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
