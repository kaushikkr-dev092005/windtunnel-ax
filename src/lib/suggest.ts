/** Pure helpers that turn a detected documentation defect into a one-sentence edit. */
import type { DriftItem } from './types';

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Turns "GET /v1/clients/{id}" into "GET /v1/customers/{id}" (or the wrong auth header into the right one) on the quoted text. */
export function suggestReplacement(original: string, d: DriftItem): string {
  if (d.area === 'auth' && d.documented) return authReplacement(original, d.documented);
  const from = d.fixes?.length ? d.fixes : staleSegments(d);
  let out = original;
  for (const f of from) out = out.replace(new RegExp(`${/[A-Za-z0-9_]/.test(f.from[0] ?? '') ? '(?<![A-Za-z0-9_])' : ''}${esc(f.from)}${/[A-Za-z0-9_]/.test(f.from.at(-1) ?? '') ? '(?![A-Za-z0-9_])' : ''}`, 'g'), f.to);
  return out;
}

/** Rewrites only the authentication instructions: the sentence that names the wrong header, and its example. */
export function authReplacement(original: string, wrongHeader: string): string {
  const h = esc(wrongHeader);
  return original
    .replace(new RegExp(`(["'])${h}:\\s*`, 'g'), '$1Authorization: Bearer ')
    .replace(new RegExp(`\`${h}\`\\s+header`, 'g'), '`Authorization` header as a bearer token (`Authorization: Bearer <api key>`)')
    .replace(new RegExp(`^(\\s*)${h}:\\s*`, 'gm'), '$1Authorization: Bearer ')
    .replace(new RegExp(h, 'g'), 'Authorization: Bearer');
}

function staleSegments(d: DriftItem): { from: string; to: string }[] {
  const dp = (d.documented ?? '').split(' ')[1]?.split('/').filter(Boolean) ?? [];
  const ap = d.actual.split(' ')[1]?.split('/').filter(Boolean) ?? [];
  return dp.flatMap((seg, i) => (ap[i] && seg !== ap[i] && !seg.startsWith('{') ? [{ from: `/${seg}`, to: `/${ap[i]}` }] : []));
}

/** Extends a one-line evidence range to the whole code fence it sits in, so the "sentence" includes its example. */
export function spanFor(lines: string[], evidenceLines: number[]): [number, number] {
  const start = Math.min(...evidenceLines);
  let end = Math.max(...evidenceLines);
  let fences = 0;
  for (let i = 0; i < end; i++) if (/^\s*(```|~~~)/.test(lines[i] ?? '')) fences++;
  if (fences % 2 === 1) {
    for (let i = end; i < lines.length; i++) {
      end = i + 1;
      if (/^\s*(```|~~~)/.test(lines[i] ?? '')) break;
    }
  }
  return [start, Math.min(end, start + 39)];
}

/** An instruction sentence plus the code example that directly follows it (a blank line may sit between them). */
export function sentenceWithExample(lines: string[], line: number): [number, number] {
  let end = line;
  let j = line; // index of the line after `line`
  while (j < lines.length && (lines[j] ?? '').trim() === '') j++;
  if (/^\s*(```|~~~)/.test(lines[j] ?? '')) {
    for (let k = j + 1; k < lines.length; k++) {
      if (/^\s*(```|~~~)/.test(lines[k] ?? '')) {
        end = k + 1;
        break;
      }
    }
  }
  return [line, Math.min(end, line + 39)];
}

export interface Suspect {
  drift: DriftItem;
  startLine: number;
  endLine: number;
}

/**
 * The next defect worth testing on this page: a wrong endpoint first, then a wrong authentication header.
 * Once the endpoint is repaired, the same function points at the authentication text, which changes nothing else.
 */
export function nextSuspect(drift: DriftItem[], page: string, lines: string[]): Suspect | null {
  const stale = drift.filter((d) => d.kind === 'STALE' && d.evidence.some((e) => e.page === page));
  const endpoint = stale.find((d) => d.area === 'endpoint');
  if (endpoint) {
    const [startLine, endLine] = spanFor(lines, endpoint.evidence.filter((e) => e.page === page).map((e) => e.startLine));
    return { drift: endpoint, startLine, endLine };
  }
  const auth = stale.find((d) => d.area === 'auth' && d.documented);
  if (auth) {
    const first = Math.min(...auth.evidence.filter((e) => e.page === page).map((e) => e.startLine));
    const [startLine, endLine] = sentenceWithExample(lines, first);
    return { drift: auth, startLine, endLine };
  }
  return null;
}