// ============================================================
//  handlers/punishments/pipeline.js
//
//  A small router for the punishment system, run the way the
//  dashboard's Express routes run middleware. Each check is a named
//  function that either lets the request carry on (returns nothing) or
//  stops it with a reason (returns stop('why')). The first stop ends the
//  run. Every check that ran is written to ctx.trace, so a log line, a
//  moderator's reply or a test can say exactly which check stopped
//  something and why.
//
//  Three pipelines use it (handlers/punishments/checks.js):
//    offence   once per reported offence: input, server, target
//    counter   once per counter the offence is routed to
//    action    once per action in a step that's about to run
//
//  Checks fail closed: a check that throws stops the run, so a
//  punishment never goes ahead because a safety check broke.
// ============================================================

export class Pipeline {
  constructor(name) {
    this.name = name;
    this.stack = [];
  }

  // use(name, fn, { when }): fn(ctx) returns nothing to carry on, or
  // stop(...) to end the run. `when(ctx)` limits a check to some requests.
  use(name, fn, { when = null } = {}) {
    this.stack.push({ name, fn, when });
    return this;
  }

  async run(ctx) {
    ctx.trace ??= [];
    for (const { name, fn, when } of this.stack) {
      if (when && !when(ctx)) continue;
      let verdict;
      try {
        verdict = await fn(ctx);
      } catch (err) {
        verdict = stop(`the ${name} check failed (${err.message})`);
      }
      if (verdict?.stop) {
        ctx.trace.push({ pipeline: this.name, check: name, ok: false, why: verdict.why });
        return { ok: false, check: name, why: verdict.why, quiet: !!verdict.quiet };
      }
      ctx.trace.push({ pipeline: this.name, check: name, ok: true });
    }
    return { ok: true };
  }

  get checks() { return this.stack.map(s => s.name); }
}

// quiet: an expected stop (staff, an exempt channel, a burst) that isn't
// worth a warning line. Without it the reason is shown to staff.
export const stop = (why, { quiet = false } = {}) => ({ stop: true, why, quiet });
