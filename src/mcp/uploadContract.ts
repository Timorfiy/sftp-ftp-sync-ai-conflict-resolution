import { z } from 'zod';

const filePath = z.string().min(1).max(4096);
export const uploadInputSchemas = {
  upload_files: {
    workspace: z.string().min(1).max(4096).describe('Workspace bucket or absolute project root.'),
    paths: z.array(filePath).min(1).max(100).describe('Saved files, relative to workspace or absolute. No directories.'),
    timeoutSeconds: z.number().int().min(1).max(60).optional().default(30),
  },
  uploads_wait: {
    workspace: z.string().min(1).max(4096),
    operationId: z.string().uuid(),
    timeoutSeconds: z.number().int().min(1).max(60).optional().default(30),
  },
};

export const uploadItemSchema = z.object({
  path: filePath,
  status: z.enum(['pending', 'uploading', 'conflict', 'uploaded', 'skipped', 'failed', 'cancelled']),
  conflictId: z.string().max(180).optional(),
  revision: z.number().int().positive().optional(),
  message: z.string().max(800).optional(),
  warnings: z.array(z.string().max(800)).max(100).optional(),
});
export type UploadItem = z.infer<typeof uploadItemSchema>;
export const uploadJobSchema = z.object({
  version: z.literal(1),
  operationId: z.string().uuid(),
  session: z.string().regex(/^[a-f0-9]{64}$/),
  workspace: z.string(),
  terminal: z.boolean(),
  files: z.array(uploadItemSchema).min(1).max(100),
});
export type UploadJob = z.infer<typeof uploadJobSchema>;

const pair = z.strictObject({ from: filePath, to: filePath });
const batch = z.array(pair).min(1).max(100);
const fileInput = {
  workspace: uploadInputSchemas.upload_files.workspace,
  timeoutSeconds: uploadInputSchemas.upload_files.timeoutSeconds,
  dryRun: z.boolean().optional().default(false).describe('Check only. No changes to remote files, project, backups or baselines.'),
};
export const fileInputSchemas = {
  delete_files: z.strictObject({ ...fileInput, paths: z.array(filePath).min(1).max(100) }),
  rename_files: z.strictObject({ ...fileInput, files: batch }),
  move_files: z.strictObject({ ...fileInput, files: batch }),
};

const fileOutcome = z.object({
  status: z.enum(['pending', 'ready', 'deleted', 'renamed', 'moved', 'notFound', 'alreadyMoved',
    'targetExists', 'conflict', 'excluded', 'blocked', 'failed', 'cancelled', 'unknown']),
  message: z.string().max(800).optional(),
  backupCreated: z.boolean().optional(),
  backupRequired: z.boolean().optional(),
  directoriesCreated: z.boolean().optional(),
  createdDirectories: z.array(filePath).optional(),
  directoriesNeeded: z.array(filePath).optional(),
  reason: z.string().optional(),
});
export type FileOutcome = z.infer<typeof fileOutcome>;
export const fileJobSchema = uploadJobSchema.extend({
  version: z.literal(2),
  kind: z.enum(['delete_files', 'rename_files', 'move_files']),
  dryRun: z.boolean(),
  files: z.array(z.union([fileOutcome.extend({ path: filePath }), fileOutcome.extend(pair.shape)])).min(1).max(100),
});
export type FileJob = z.infer<typeof fileJobSchema>;
export type BridgeJob = UploadJob | FileJob;
export function jobSummary(job: BridgeJob): Record<string, unknown> {
  if (job.version === 1) return uploadSummary(job);
  const { operationId, workspace, kind, dryRun, terminal, files } = job;
  const count = (...statuses: FileOutcome['status'][]) => files.filter(file => statuses.includes(file.status)).length;
  const conflicts = count('targetExists', 'conflict');
  const failed = count('excluded', 'blocked', 'failed', 'unknown') + (kind === 'delete_files' ? 0 : count('notFound'));
  return {
    ok: terminal && !failed && !conflicts && !count('cancelled', 'pending'),
    operationId, workspace, kind, dryRun, terminal, total: files.length,
    deleted: count('deleted'), renamed: count('renamed'), moved: count('moved'), notFound: count('notFound'),
    alreadyMoved: count('alreadyMoved'), ready: count('ready'), failed, conflicts,
    cancelled: count('cancelled'), unknown: count('unknown'), files,
  };
}

export function uploadSummary(job: UploadJob): Record<string, unknown> {
  return {
    operationId: job.operationId,
    workspace: job.workspace,
    terminal: job.terminal,
    uploaded: job.files.filter(file => file.status === 'uploaded').length,
    total: job.files.length,
    // Successful paths without warnings are already known to the caller.
    files: job.files.filter(file => file.status !== 'uploaded' || file.warnings?.length),
  };
}
