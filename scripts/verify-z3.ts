import { init, killThreads, type Bool, type Context } from 'z3-solver';

if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
  console.warn(
    'WARNING: Running verify-z3.ts under Bun is unsupported due to upstream worker_threads Emscripten assertions in z3-solver@5.5.0. Run with Node.js: `node ./scripts/verify-z3.ts`.',
  );
}

interface TheoremResult {
  name: string;
  status: 'PROVEN' | 'COUNTEREXAMPLE' | 'UNKNOWN';
  detail: string;
}

async function proveByRefutation<Name extends string>(
  ctx: Context<Name>,
  name: string,
  buildNegatedClaim: (c: Context<Name>) => Bool<Name>
): Promise<TheoremResult> {
  const solver = new ctx.Solver();
  solver.add(buildNegatedClaim(ctx));
  const check = await solver.check();

  if (check === 'unsat') {
    return { name, status: 'PROVEN', detail: 'unsat' };
  }
  if (check === 'sat') {
    return {
      name,
      status: 'COUNTEREXAMPLE',
      detail: `sat\n${solver.model().toString()}`,
    };
  }
  return { name, status: 'UNKNOWN', detail: String(check) };
}

async function main(): Promise<void> {
  const { Context, em } = await init();
  const results: TheoremResult[] = [];

  try {
    const ctx = Context('relay_swarm');

    // 1. isBetterScore strict irreflexivity (min & max)
    results.push(
      await proveByRefutation(ctx, 'isBetterScore_irreflexive_min', (c) => {
        const a = c.Int.const('a');
        return a.lt(a);
      })
    );
    results.push(
      await proveByRefutation(ctx, 'isBetterScore_irreflexive_max', (c) => {
        const a = c.Int.const('a');
        return a.gt(a);
      })
    );

    // 2. isBetterScore asymmetry & transitivity (min & max)
    results.push(
      await proveByRefutation(ctx, 'isBetterScore_asymmetric_min', (c) => {
        const a = c.Int.const('a');
        const b = c.Int.const('b');
        return c.And(a.lt(b), b.lt(a));
      })
    );
    results.push(
      await proveByRefutation(ctx, 'isBetterScore_asymmetric_max', (c) => {
        const a = c.Int.const('a');
        const b = c.Int.const('b');
        return c.And(a.gt(b), b.gt(a));
      })
    );
    results.push(
      await proveByRefutation(ctx, 'isBetterScore_transitive_min', (c) => {
        const a = c.Int.const('a');
        const b = c.Int.const('b');
        const d = c.Int.const('d');
        return c.And(a.lt(b), b.lt(d), c.Not(a.lt(d)));
      })
    );
    results.push(
      await proveByRefutation(ctx, 'isBetterScore_transitive_max', (c) => {
        const a = c.Int.const('a');
        const b = c.Int.const('b');
        const d = c.Int.const('d');
        return c.And(a.gt(b), b.gt(d), c.Not(a.gt(d)));
      })
    );

    // 3. promote_if_better monotonicity (best score never regresses, min & max)
    results.push(
      await proveByRefutation(ctx, 'promote_if_better_monotone_min', (c) => {
        const best = c.Int.const('best');
        const candidate = c.Int.const('candidate');
        const nextBest = c.If(candidate.lt(best), candidate, best);
        return c.Not(nextBest.le(best));
      })
    );
    results.push(
      await proveByRefutation(ctx, 'promote_if_better_monotone_max', (c) => {
        const best = c.Int.const('best');
        const candidate = c.Int.const('candidate');
        const nextBest = c.If(candidate.gt(best), candidate, best);
        return c.Not(nextBest.ge(best));
      })
    );

    // 4. budget_can_spawn budget cap never exceeded (spent + cost <= cap)
    results.push(
      await proveByRefutation(ctx, 'budget_can_spawn_bounded', (c) => {
        const spent = c.Int.const('spent');
        const cost = c.Int.const('cost');
        const cap = c.Int.const('cap');
        const canSpawn = c.And(
          spent.ge(0),
          cost.ge(0),
          cap.ge(0),
          spent.add(cost).le(cap)
        );
        const newSpent = c.If(canSpawn, spent.add(cost), spent);
        return c.And(spent.le(cap), cost.ge(0), c.Not(newSpent.le(cap)));
      })
    );

    // 5. clamp_target bounded target always inside [minVal, maxVal] when minVal <= maxVal
    results.push(
      await proveByRefutation(ctx, 'clamp_target_in_bounds', (c) => {
        const value = c.Int.const('value');
        const minVal = c.Int.const('minVal');
        const maxVal = c.Int.const('maxVal');
        const clamped = c.If(
          value.lt(minVal),
          minVal,
          c.If(value.gt(maxVal), maxVal, value)
        );
        return c.And(
          minVal.le(maxVal),
          c.Not(c.And(clamped.ge(minVal), clamped.le(maxVal)))
        );
      })
    );

    // 6. leg_counter_next strictly increasing leg IDs (next > current)
    results.push(
      await proveByRefutation(ctx, 'leg_counter_next_strictly_increasing', (c) => {
        const current = c.Int.const('current');
        const next = current.add(1);
        return c.And(current.ge(0), c.Not(next.gt(current)));
      })
    );
  } finally {
    await killThreads(em);
  }

  console.log('==> z3-solver (WASM) SMT Refutation Proofs');
  let failures = 0;
  for (const r of results) {
    if (r.status === 'PROVEN') {
      console.log(`  [PROVEN (unsat)] ${r.name}`);
    } else {
      failures++;
      console.error(`  [${r.status}] ${r.name}: ${r.detail}`);
    }
  }

  console.log(
    `==> Summary: ${results.length - failures}/${results.length} theorems PROVEN (unsat)`
  );

  if (failures > 0) {
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error('z3-solver verification failed:', err);
  process.exit(1);
});
