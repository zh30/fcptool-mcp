import * as z from 'zod';

export const libPath = z.string().describe('Absolute path to a .fcpbundle library (~/ allowed)');
export const nonEmptyLibPath = z.string().min(1).describe('Absolute path to a .fcpbundle library (~/ allowed)');
export const autoUpgrade = z.boolean().optional().describe('Upgrade an older-catalog library when opening it (fcptool --update). Irreversible for older Final Cut Pro versions.');
export const fresh = z.boolean().optional().describe('Bypass the cache and re-read from fcptool');

export const settingsShape = {
  colorProcessingMode: z.enum(['standard-gamut-sdr', 'wide-gamut-hdr', 'legacy-wide-gamut']).optional(),
  mediaLocation: z.string().min(1).optional().describe('"project" (inside the library) or an absolute folder path'),
  cacheLocation: z.string().min(1).optional().describe('"project" or an absolute folder path'),
  motionContentLocation: z.enum(['project', 'templates']).optional(),
  backupPolicy: z.string().min(1).optional().describe('"none", "default" (Final Cut Backups folder) or an absolute folder path'),
};

export const docInput = {
  path: z.string().optional().describe('Absolute path to an .fcpxml file or .fcpxmld bundle'),
  xml: z.string().optional().describe('Inline FCPXML document text (instead of path)'),
};

export const mediaShape = {
  withoutMedia: z.boolean().optional().describe('Copy without any media; clips may show as missing in the destination'),
  includeOriginalMedia: z.boolean().optional(),
  includeOptimizedMedia: z.boolean().optional(),
  includeProxyMedia: z.boolean().optional(),
  copyExternalMedia: z.boolean().optional().describe('Copy media stored outside the source library into the destination library'),
};

export const batchSchemas = {
  library_inspect: z.object({
    path: nonEmptyLibPath,
    include: z.array(z.enum(['info', 'settings', 'events'])).optional(),
    fresh,
    autoUpgrade,
  }).strict(),
  library_create: z.object({
    path: nonEmptyLibPath,
    events: z.array(z.string().min(1)).optional(),
    settings: z.object(settingsShape).strict().optional(),
  }).strict(),
  library_settings: z.object({
    path: nonEmptyLibPath,
    ...settingsShape,
    set: z.object(settingsShape).strict().optional(),
    autoUpgrade,
  }).strict(),
  library_upgrade: z.object({
    path: nonEmptyLibPath,
  }).strict(),
  event_list: z.object({
    path: nonEmptyLibPath,
    fresh,
    autoUpgrade,
  }).strict(),
  event_create: z.object({
    path: nonEmptyLibPath,
    names: z.array(z.string().min(1)).min(1),
    autoUpgrade,
  }).strict(),
  event_copy: z.object({
    from: nonEmptyLibPath,
    to: nonEmptyLibPath,
    names: z.array(z.string().min(1)).min(1),
    ...mediaShape,
    autoUpgrade,
  }).strict(),
  xml_validate: z.object({
    path: z.string().min(1).optional(),
    xml: z.string().min(1).optional(),
    engine: z.enum(['auto', 'fast', 'fcptool']).optional(),
  }).strict(),
  xml_inspect: z.object({
    path: z.string().min(1).optional(),
    xml: z.string().min(1).optional(),
    detail: z.enum(['summary', 'timeline', 'full']).optional(),
    maxItems: z.number().int().positive().optional(),
  }).strict(),
  xml_import: z.object({
    path: z.string().min(1).optional(),
    xml: z.string().min(1).optional(),
    into: z.string().min(1).optional(),
    newLibrary: z.string().min(1).optional(),
    conflictResolution: z.enum(['cancel', 'keep-both', 'replace']).optional(),
    validateFirst: z.boolean().optional(),
    autoUpgrade,
  }).strict(),
  xml_export: z.object({
    library: nonEmptyLibPath,
    output: z.string().min(1).optional(),
    dtdVersion: z.string().min(1).optional(),
    metadataView: z.string().min(1).optional(),
    inspect: z.enum(['none', 'summary', 'timeline', 'full']).optional(),
    maxItems: z.number().int().positive().optional(),
    autoUpgrade,
  }).strict(),
} as const;

export type BatchOpName = keyof typeof batchSchemas;

export function formatZodIssues(op: string, error: z.ZodError): string {
  const parts = error.issues.map((issue) => {
    const loc = issue.path.length ? issue.path.join('.') : 'args';
    return `${loc}: ${issue.message}`;
  });
  return `invalid arguments for ${op}: ${parts.join('; ')}`;
}
