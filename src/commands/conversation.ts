/**
 * Agent conversations: adopt one into a task (`dolly reindex`), or reopen the
 * one a task was worked in (`dolly continue`).
 */
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { bool, num, str, type Args } from '../core/args.js';
import { color, printableLine } from '../core/render.js';
import { insideClaudeCode, isOpencodeSession, isSessionId, resumeArgs, resumeBin, resumeCommand } from '../core/session.js';
import { listSessions } from '../core/transcript.js';
import { agentMarker } from '../core/tty.js';
import type { Task } from '../core/types.js';
import {
  applyReindex,
  importedTurns,
  loadTranscript,
  renderDigest,
  selectSegments,
  type ReindexOpts,
} from '../reindex.js';
import { fail, guardDone, jsonOut, openStore, refArg, resolveRef, taskJson } from './shared.js';

export async function cmdReindex(args: Args): Promise<void> {
  const store = openStore(false);
  const cwd = store.project;

  if (bool(args, 'list')) {
    const sessions = listSessions(cwd);
    if (bool(args, 'json')) return jsonOut({ cwd, sessions });
    if (!sessions.length) {
      process.stdout.write(`no transcripts found for ${cwd} — none from Claude Code or opencode\n`);
      return;
    }
    process.stdout.write(`transcripts for ${cwd}\n`);
    sessions.forEach((s, i) => {
      const when = new Date(s.mtime).toISOString().replace(/\.\d+Z$/, 'Z');
      const kb = `${Math.round(s.size / 1024)}kb`;
      process.stdout.write(
        `  ${i === 0 ? color.green('▸') : ' '} ${s.sessionId.slice(0, 8)}  ${when}  ${kb.padStart(7)}` +
          `${i === 0 ? color.dim('  (newest — the live session)') : ''}\n`,
      );
    });
    return;
  }

  guardDone(store, str(args, 'status'));
  const opts: ReindexOpts = {
    session: str(args, 'session'),
    file: str(args, 'file'),
    allTurns: bool(args, 'all-turns'),
    limit: num(args, 'limit'),
    into: str(args, 'into'),
    title: str(args, 'title'),
    status: str(args, 'status'),
    apply: bool(args, 'apply'),
    rebuild: bool(args, 'rebuild'),
    includeThinking: bool(args, 'include-thinking') || store.config.reindex.includeThinking,
  };

  const transcript = loadTranscript(cwd, opts);
  const segments = selectSegments(transcript, opts);

  if (!opts.apply) {
    let target: Task | null = null;
    if (store.exists) {
      // the digest is informational: an unresolvable target means "none", so
      // resolve without the picker (resolveRef exits on ambiguity off a TTY)
      try {
        target = store.resolve(opts.into ?? 'current');
      } catch {
        target = null;
      }
    }
    const imported = target ? importedTurns(target) : new Set<string>();
    if (bool(args, 'json')) {
      return jsonOut({
        session: transcript.sessionId,
        file: transcript.file,
        title: transcript.title,
        cwd: transcript.cwd,
        branch: transcript.branch,
        startedAt: transcript.startedAt,
        endedAt: transcript.endedAt,
        tools: transcript.tools,
        target: target ? { id: target.meta.id, slug: target.meta.slug } : null,
        importedTurns: [...imported],
        segments,
        markdown: renderDigest(transcript, segments, imported, target),
      });
    }
    process.stdout.write(`${renderDigest(transcript, segments, imported, target)}\n`);
    return;
  }

  store.init();
  const res = applyReindex(store, transcript, opts);
  if (bool(args, 'json')) {
    return jsonOut({
      session: transcript.sessionId,
      created: res.created,
      imported: res.imported,
      skipped: res.skipped,
      rebuilt: res.rebuilt,
      ...taskJson(res.task),
    });
  }
  process.stdout.write(
    `${res.created ? 'created' : 'updated'} ${color.bold(res.task.meta.id)} ${res.task.meta.title}\n`,
  );
  process.stdout.write(
    `imported ${res.imported} step(s) from session ${transcript.sessionId.slice(0, 8)}` +
      `${res.skipped ? `, skipped ${res.skipped} already present` : ''}` +
      `${res.rebuilt ? `, dropped ${res.rebuilt} for rebuild` : ''}\n`,
  );
  process.stdout.write(
    `${color.yellow('spec is a mechanical import')} — replace it with a written one:\n` +
      `  dolly spec ${res.task.meta.id} --short "<2-5 lines>" --file <spec.md> --reason "reindexed from session ${transcript.sessionId.slice(0, 8)}"\n`,
  );
}

/**
 * Reopen the Claude Code conversation a task was worked in. Prints the command
 * rather than executing it whenever exec would be wrong — inside Claude Code
 * (spawning an interactive TUI from a tool call) or with no terminal.
 */
export async function cmdContinue(args: Args): Promise<void> {
  const store = openStore();
  const task = await resolveRef(store, refArg(args));
  // only ids that look like ids: the list came through git, and one of them
  // becomes an argument of the command this runs
  const recorded = task.meta.sessions;
  const sessions = recorded.filter(isSessionId);
  const odd = recorded.length - sessions.length;
  if (odd) process.stderr.write(color.yellow(`dolly: ignoring ${odd} recorded session id(s) on ${task.meta.id} that are not session ids\n`));
  if (!sessions.length) {
    fail(
      `no conversation recorded for ${task.meta.id} — steps logged from inside Claude Code or opencode capture the session automatically`,
    );
  }
  const which = str(args, 'session');
  const id = which ? sessions.find((s) => s.startsWith(which)) : sessions[sessions.length - 1];
  if (!id) fail(`no session matching "${printableLine(which ?? '', 80)}" on ${task.meta.id} — has: ${sessions.join(', ')}`);

  const fork = bool(args, 'fork');
  if (fork && isOpencodeSession(id)) {
    fail(`opencode cannot fork a session from its TUI — reopen it with \`opencode --session ${id}\`, or fork non-interactively with \`opencode run --session ${id} --fork "<prompt>"\``);
  }
  const cmd = resumeCommand(id, fork);

  if (bool(args, 'json')) {
    return jsonOut({ task: task.meta.id, session: id, sessions, command: cmd, fork });
  }
  // any agent, not only Claude Code: one whose shell has a PTY would otherwise
  // get a TUI spawned inside its tool call
  const agent = insideClaudeCode() ? 'Claude Code' : agentMarker();
  if (bool(args, 'print') || agent || !process.stdout.isTTY) {
    if (agent) {
      process.stdout.write(
        `${color.dim(`already inside ${agent === 'Claude Code' ? agent : `an agent (${agent} is set)`} — run this in a terminal:`)}\n`,
      );
    }
    process.stdout.write(`${cmd}\n`);
    if (sessions.length > 1) {
      process.stdout.write(
        color.dim(`${sessions.length} sessions on this task: ${sessions.map((s) => s.slice(0, 8)).join(', ')}\n`),
      );
    }
    return;
  }
  process.stdout.write(`${color.dim(`resuming ${id.slice(0, 8)} for ${task.meta.id}…`)}\n`);
  const bin = resumeBin(id);
  const res = spawnSync(bin, resumeArgs(id, fork), { stdio: 'inherit' });
  if (res.error) fail(`could not launch ${bin} — run manually: ${cmd}`);
  // killed by a signal: status is null, and 0 would report success
  process.exit(res.status ?? (res.signal ? 128 + (os.constants.signals[res.signal] ?? 0) : 1));
}
