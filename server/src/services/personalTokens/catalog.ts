import fs from 'fs';
import path from 'path';
import type { Application } from 'express';
import { tokenDenial } from './denyRules';

// ─────────────────────────────────────────────────────────────────────────────
// Catalogue of the panel API for the personal tokens' MCP (list_api_endpoints,
// get_api_doc), read from the Express router stack itself: every route under
// /api (method + path), with the route file that declares it. The header
// comments of the route files document bodies, answers and error codes:
// get_api_doc returns that comment. Denied routes (denyRules.ts) and /api/v1
// are left out. Built once per process (the routers never change at runtime).
// ─────────────────────────────────────────────────────────────────────────────

export interface ApiEndpoint {
  method: string;
  path: string;
  /** Route file (e.g. "sites.routes"), when known. */
  file: string | null;
}

interface Layer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle?: { stack?: Layer[] } & ((...a: unknown[]) => unknown);
  regexp?: RegExp & { fast_slash?: boolean };
  keys?: Array<{ name: string | number }>;
  name?: string;
}

/** Router objects → the route module that exports them (from the module cache). */
function routerFiles(): Map<unknown, { name: string; filename: string }> {
  const out = new Map<unknown, { name: string; filename: string }>();
  for (const [filename, mod] of Object.entries(require.cache)) {
    if (!mod || !/[\\/]src[\\/](routes|services)[\\/]/.test(filename) || /node_modules/.test(filename)) continue;
    const exp = mod.exports as Record<string, unknown> | undefined;
    if (!exp || typeof exp !== 'object' && typeof exp !== 'function') continue;
    const name = path.basename(filename).replace(/\.(ts|js)$/, '');
    for (const v of Object.values(exp)) {
      if (typeof v === 'function' && Array.isArray((v as { stack?: unknown }).stack) && !out.has(v)) out.set(v, { name, filename });
    }
  }
  return out;
}

/** The literal path of a mounted router's layer ('' for '/'); null when it is not a plain path. */
function mountPath(layer: Layer): string | null {
  const rx = layer.regexp;
  if (!rx) return null;
  if (rx.fast_slash) return '';
  let src = rx.source;
  src = src.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\(\?=\\\/\|\$\)$/, '').replace(/\\\/\?\$$/, '').replace(/\$$/, '');
  let i = 0;
  src = src.replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, () => `:${String(layer.keys?.[i++]?.name ?? 'param')}`);
  src = src.replace(/\\(.)/g, '$1');
  if (/[()[\]?*+|^$\\]/.test(src)) return null;
  return src;
}

function walk(stack: Layer[], prefix: string, file: string | null, files: Map<unknown, { name: string }>, out: ApiEndpoint[], depth: number): void {
  if (depth > 8) return;
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        if (typeof p !== 'string') continue;
        for (const m of Object.keys(layer.route.methods)) {
          if (m === '_all') continue;
          out.push({ method: m.toUpperCase(), path: `${prefix}${p === '/' ? '' : p}` || '/', file });
        }
      }
      continue;
    }
    const sub = layer.handle?.stack;
    if (!Array.isArray(sub)) continue;
    const mp = mountPath(layer);
    if (mp === null) continue;
    walk(sub, `${prefix}${mp}`, files.get(layer.handle)?.name ?? file, files, out, depth + 1);
  }
}

let cached: ApiEndpoint[] | null = null;

/** Every /api route a personal token may call (denied ones and /api/v1 left out), sorted by path. */
export function apiCatalog(app: Application): ApiEndpoint[] {
  if (cached) return cached;
  const files = routerFiles();
  const root = (app as unknown as { _router?: { stack: Layer[] } })._router;
  const all: ApiEndpoint[] = [];
  if (root) walk(root.stack, '', null, files, all, 0);
  const seen = new Set<string>();
  const out: ApiEndpoint[] = [];
  for (const e of all) {
    if (!e.path.startsWith('/api/')) continue;
    const rel = e.path.slice('/api'.length);
    if (tokenDenial(e.method, rel.replace(/:[A-Za-z0-9_]+/g, '1')) !== null) continue;
    const k = `${e.method} ${e.path}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  cached = out;
  return out;
}

/** Tests: rebuild the catalogue. */
export function resetApiCatalogForTests(): void { cached = null; }

/**
 * The documentation comment of a route file: every comment line of its first lines (the header comment lists
 * the routes, their bodies, answers and error codes). null when the file is unknown.
 */
export function routeFileDoc(name: string): { file: string; doc: string } | null {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name)) return null;
  const wanted = name.replace(/\.(ts|js)$/, '');
  const entry = Object.keys(require.cache).find((f) => /[\\/]src[\\/](routes|services)[\\/]/.test(f) && !/node_modules/.test(f)
    && path.basename(f).replace(/\.(ts|js)$/, '') === wanted);
  if (!entry) return null;
  let text: string;
  try { text = fs.readFileSync(entry, 'utf8'); } catch { return null; }
  const lines = text.split('\n').slice(0, 160);
  const doc: string[] = [];
  let inBlock = false;
  for (const l of lines) {
    const t = l.trim();
    if (inBlock) { doc.push(t.replace(/^\*\/?/, '').trim()); if (t.includes('*/')) inBlock = false; continue; }
    if (t.startsWith('/*')) { inBlock = !t.includes('*/'); doc.push(t.replace(/^\/\*+|\*+\/$/g, '').trim()); continue; }
    if (t.startsWith('//')) doc.push(t.replace(/^\/\/ ?/, ''));
  }
  const out = doc.filter((l) => !/^[─═\-=]{6,}$/.test(l) && !/eslint-disable/.test(l)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { file: wanted, doc: out.slice(0, 16_000) || '(no documentation comment in this file: read the route list of list_api_endpoints)' };
}
