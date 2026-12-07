import type { ResolverFactory } from "oxc-resolver"
import { shared, workerCount } from "./pool.ts"
import { scanFile, type Scan, type ScanJob } from "./scan.ts"

export const scanHere = async (job: ScanJob, resolver: ResolverFactory): Promise<Scan[]> =>
  job.files.map((file) => scanFile(job, file, resolver))

export const scanInWorkers = (job: ScanJob, workers = workerCount(job.files.length)): Promise<Scan[]> | undefined =>
  workers <= 1 ? undefined : shared(job.files, workers, (files) => ({ kind: "scan", job, files }))
