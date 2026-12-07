import { parentPort, workerData } from "node:worker_threads"
import type { Task } from "./pool.ts"
import { newResolver } from "./resolver.ts"
import { scanFile } from "./scan.ts"
import { stringsOf } from "./strings.ts"

const answer = (task: Task): unknown => {
  if (task.kind === "scan") {
    const resolver = newResolver()
    return task.files.map((file) => scanFile(task.job, file, resolver))
  }
  return task.items.map(({ file, source }) => {
    try {
      return stringsOf(file, source)
    } catch {
      return null
    }
  })
}

parentPort?.postMessage(answer(workerData as Task))
