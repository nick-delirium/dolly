/**
 * `dolly doctor`: the report from src/doctor.ts, grouped, and `--fix` for
 * the repairs it offers — each listed before any is applied.
 */
import { bool, type Args } from '../core/args.js';
import { color, printable } from '../core/render.js';
import { GROUPS, applyFixes, diagnose, type DoctorReport, type Finding, type Severity } from '../doctor.js';
import { jsonOut } from './shared.js';

const MARK: Record<Severity, string> = {
  error: color.red('✗'),
  warning: color.yellow('!'),
  info: color.dim('·'),
  ok: color.green('✓'),
};

function counts(r: DoctorReport): { errors: number; warnings: number; fixable: number } {
  return {
    errors: r.findings.filter((f) => f.severity === 'error').length,
    warnings: r.findings.filter((f) => f.severity === 'warning').length,
    fixable: new Set(r.findings.filter((f) => f.fix).map((f) => f.fix!.describe)).size,
  };
}

function asJson(r: DoctorReport) {
  const c = counts(r);
  return {
    ok: c.errors === 0,
    project: r.project,
    store: r.store,
    errors: c.errors,
    warnings: c.warnings,
    groups: GROUPS.map((g) => ({
      id: g.id,
      title: g.title,
      findings: r.findings
        .filter((f) => f.group === g.id)
        .map((f) => ({ severity: f.severity, code: f.code, message: f.message, file: f.file, line: f.line, fix: f.fix?.describe })),
    })).filter((g) => g.findings.length),
  };
}

function line(f: Finding): string {
  const where = f.file ? `${printable(f.file)}${f.line ? `:${f.line}` : ''} — ` : '';
  const msg = `${where}${printable(f.message)}`;
  return `  ${MARK[f.severity]} ${f.severity === 'info' || f.severity === 'ok' ? color.dim(msg) : msg}${f.fix ? color.dim(' [fixable]') : ''}`;
}

function print(r: DoctorReport): void {
  for (const g of GROUPS) {
    const fs = r.findings.filter((f) => f.group === g.id);
    if (!fs.length) continue;
    process.stdout.write(`\n${color.bold(g.title)}\n`);
    for (const f of fs) process.stdout.write(`${line(f)}\n`);
  }
  const c = counts(r);
  process.stdout.write(
    `\n${c.errors ? color.red(`${c.errors} error(s)`) : color.green('no errors')}, ${c.warnings} warning(s)` +
      `${c.fixable ? ` — ${c.fixable} can be fixed safely: \`dolly doctor --fix\`` : ''}\n`,
  );
}

export function cmdDoctor(args: Args): void {
  // read-only means no derived cache written either: every task is read from its files
  process.env.DOLLY_NO_CACHE = '1';
  const json = bool(args, 'json');
  const report = diagnose();
  if (!bool(args, 'fix')) {
    if (json) jsonOut(asJson(report));
    else {
      process.stdout.write(`${color.bold('dolly doctor')} ${color.dim(report.project)}\n`);
      print(report);
    }
    if (counts(report).errors) process.exitCode = 1;
    return;
  }
  const fixes = [...new Set(report.findings.filter((f) => f.fix).map((f) => f.fix!.describe))];
  const skipped = !report.writable ? report.findings.filter((f) => f.fix?.store).map((f) => f.fix!.describe) : [];
  const dry = bool(args, 'dry-run');
  if (!json) {
    process.stdout.write(fixes.length ? `${color.bold(dry ? 'would fix' : 'fixing')}:\n${fixes.map((d) => `  - ${d}${skipped.includes(d) ? color.dim(' (skipped: this dolly may not write this store)') : ''}`).join('\n')}\n` : 'nothing to fix safely\n');
  }
  if (dry || !fixes.length) {
    if (json) jsonOut({ fixes, applied: [], report: asJson(report) });
    if (counts(report).errors) process.exitCode = 1;
    return;
  }
  const done = applyFixes(report);
  const after = diagnose();
  if (json) jsonOut({ fixes, applied: done, report: asJson(after) });
  else {
    for (const d of done) process.stdout.write(`  ${color.green('✓')} ${printable(d)}\n`);
    print(after);
  }
  if (counts(after).errors) process.exitCode = 1;
}
