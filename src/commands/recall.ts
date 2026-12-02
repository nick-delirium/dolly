/**
 * Searching the store: `dolly recall` (full text over every note, spec, plan
 * and dream) and `dolly why` (the tasks, commits and prose behind files).
 */
import { bool, list, num, str, type Args } from '../core/args.js';
import { color, renderRecall, renderWhy, renderWhyMany, shownPath } from '../core/render.js';
import { STORE_GONE, knownStores, parseSince, recall, why, type RecallHit } from '../core/recall.js';
import { aliasMap } from '../core/identity.js';
import { relatedByFiles } from '../core/related.js';
import { fail, jsonOut, openStore, resolveRef } from './shared.js';

/** default hits for an agent; --json defaults wider since it is parsed, not read */
const RECALL_TEXT_LIMIT = 8;
const RECALL_JSON_LIMIT = 100;
/** bytes of default text output — it lands in an agent context */
const RECALL_CAP = 3000;

function hitJson(h: RecallHit, cwd = process.cwd()) {
  return {
    project: h.store.project,
    task: h.task ? { id: h.task.meta.id, title: h.task.meta.title, status: h.task.meta.status } : null,
    kind: h.kind,
    label: h.label,
    heading: h.heading,
    path: shownPath(h.file, cwd),
    line: h.line,
    snippet: h.snippet,
    decision: h.decision,
    at: h.at || null,
    score: h.score,
  };
}

export async function cmdRecall(args: Args): Promise<void> {
  // a quoted multi-word argument is a phrase: its exact wording ranks higher
  const query = args.positional
    .slice(1)
    .map((p) => (/\s/.test(p.trim()) && !p.includes('"') ? `"${p.trim()}"` : p))
    .join(' ')
    .trim();
  if (!query) fail('usage: dolly recall <words...> [--kind k,..] [--status s] [--since 30d] [--task ref] [-n N] [--all-projects] [--json]');
  const all = bool(args, 'all-projects');
  const store = openStore(!all);
  const json = bool(args, 'json');
  const limit = num(args, 'limit');
  let since: string | undefined;
  try {
    since = str(args, 'since') ? parseSince(str(args, 'since')!) : undefined;
  } catch (err) {
    fail((err as Error).message);
  }
  const ref = str(args, 'task');
  const taskId = ref ? (await resolveRef(store, ref)).meta.id : undefined;
  const { stores, skipped } = all ? knownStores(store.exists ? store : null) : { stores: [store], skipped: [] };
  let res: ReturnType<typeof recall>;
  try {
    res = recall(stores, query, {
      kinds: list(args, 'kind'),
      status: str(args, 'status'),
      since,
      taskId,
      limit: limit ?? (json ? RECALL_JSON_LIMIT : RECALL_TEXT_LIMIT),
    });
  } catch (err) {
    fail((err as Error).message);
  }
  // a store that could not be searched is not a store with nothing in it:
  // the only one failing is an error, never "0 matches"
  const searched = stores.length;
  const failed = res.skipped.length;
  for (const s of skipped) res.skipped.push(s);
  const nothingSearched = searched > 0 && failed >= searched;
  if (json) {
    jsonOut({ query, total: res.total, fuzzy: res.fuzzy, suggest: res.suggest, skipped: res.skipped, hits: res.hits.map((h) => hitJson(h)) });
    if (nothingSearched) process.exitCode = 1;
    return;
  }
  if (nothingSearched && !all) fail(`could not search ${res.skipped[0].root} — ${res.skipped[0].reason}`);
  process.stdout.write(`${renderRecall(query, res, { cap: limit ? undefined : RECALL_CAP, multi: all })}\n`);
  // dead index entries are the norm (deleted checkouts), so a count; a store
  // that is there but could not be read is named, with why
  const gone = res.skipped.filter((s) => s.reason === STORE_GONE);
  for (const s of res.skipped.filter((x) => x.reason !== STORE_GONE)) {
    process.stderr.write(color.yellow(`dolly: could not search ${s.root} — ${s.reason}\n`));
  }
  if (gone.length) {
    process.stderr.write(color.dim(`dolly: skipped ${gone.length} store(s) that are gone — dolly projects --prune\n`));
  }
  if (nothingSearched) process.exitCode = 1;
}

/**
 * "Who has been in this code, and why": one file gets its full story — the
 * steps that recorded it, the commits, the prose naming it. Several files get
 * the tasks across all of them ranked by how rare the shared files are (what
 * `related --files` was), then their commits.
 */
export function cmdWhy(args: Args): void {
  const files = [...args.positional.slice(1), ...list(args, 'files')].map((f) => f.trim()).filter(Boolean);
  if (!files.length) fail('usage: dolly why <file...> [--json]');
  const store = openStore();
  // a person's handles are one author (config `aliases`)
  const aliases = aliasMap(store.config);
  const whyJson = (w: ReturnType<typeof why>) => ({
    file: w.file,
    renamedFrom: w.renamedFrom,
    touched: w.touched.map(({ task, entries }) => ({
      id: task.meta.id,
      title: task.meta.title,
      status: task.meta.status,
      steps: entries.map((e) => ({ at: e.at, by: aliases.get(e.user) ?? e.user, text: e.text, ref: e.ref ?? null })),
    })),
    commits: w.commits,
    prose: w.prose.map((h) => hitJson(h)),
  });
  if (files.length === 1) {
    const w = why(store, files[0]);
    if (bool(args, 'json')) return jsonOut(whyJson(w));
    process.stdout.write(`${renderWhy(w)}\n`);
    return;
  }
  const reports = files.map((f) => why(store, f));
  // ranked over what each file is now and was called before a rename
  const related = relatedByFiles(store, reports.flatMap((r) => [r.file, ...r.renamedFrom]));
  if (bool(args, 'json')) {
    return jsonOut({
      files: reports.map((r) => r.file),
      related: related.map((r) => ({ id: r.task.meta.id, title: r.task.meta.title, status: r.task.meta.status, shared: r.shared, outcome: r.outcome, score: r.score })),
      reports: reports.map(whyJson),
    });
  }
  process.stdout.write(`${renderWhyMany(reports, related)}\n`);
}
