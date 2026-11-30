// POST /api/align-and-edit — self-contained alignment handler for Vercel Function & local dev server.
import { runAlignAndEdit } from '../align.ts';
import { readPointSpeakEnv, type PointSpeakEnv } from '../env.ts';
import { toNodeHandler } from '../node-adapter.ts';
import { MAX_REQUEST_BYTES } from '../wav-check.ts';

export function handleAlignAndEdit(req: Request, env: PointSpeakEnv = readPointSpeakEnv()): Promise<Response> {
  return runAlignAndEdit(req, { env });
}

export default toNodeHandler(req => handleAlignAndEdit(req), MAX_REQUEST_BYTES);
