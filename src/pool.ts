import { availableParallelism } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import type { Scan, ScanJob } from "./scan.ts"
import type { Found } from "./strings.ts"

export type Task =
  | { readonly kind: "scan"; readonly job: ScanJob; readonly files: readonly string[] }
  | { readonly kind: "strings"; readonly items: readonly { readonly file: string; readonly source: string }[] }

export type Answer<T extends Task> = T extends { kind: "scan" } ? Scan[] : (Found[] | null)[]

const itemsPerWorker = 300

export const workerCount = (items: number): number =>
  Math.max(1, Math.min(8, availableParallelism() - 1, Math.floor(items / itemsPerWorker)))

const workerFile = new URL(`./worker${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url)

const inWorker = <T extends Task>(task: T): Promise<Answer<T>> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(workerFile, { workerData: task })
    worker.once("message", (answer: Answer<T>) => {
      resolve(answer)
      void worker.terminate()
    })
    worker.once("error", reject)
    worker.once("exit", (code) => reject(new Error(`a ts-packwerk worker stopped with exit code ${String(code)}`)))
  })

export const shared = async <Item, T extends Task>(
  items: readonly Item[],
  workers: number,
  task: (share: readonly Item[]) => T,
): Promise<Answer<T>[number][]> => {
  const shares = Array.from({ length: workers }, (_, index) => items.filter((_item, at) => at % workers === index))
  const answers = await Promise.all(shares.map((share) => inWorker(task(share))))
  return items.map((_item, at) => answers[at % workers]?.[Math.floor(at / workers)] as Answer<T>[number])
}
