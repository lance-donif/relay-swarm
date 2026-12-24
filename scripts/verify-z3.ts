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

    // 7. luby_budget_clamped_in_bounds: min(max, base * mult) in [base, max]
    results.push(
      await proveByRefutation(ctx, 'luby_budget_clamped_in_bounds', (c) => {
        const base = c.Int.const('base');
        const max = c.Int.const('max');
        const mult = c.Int.const('mult');
        const raw = base.mul(mult);
        const budget = c.If(raw.le(max), raw, max);
        return c.And(
          base.gt(0),
          max.ge(base),
          mult.ge(1),
          c.Not(c.And(budget.ge(base), budget.le(max)))
        );
      })
    );

    // 8. alps_age_layer_isolation: age > maxAge(layer) cannot stay, old cannot compete in younger layer
    results.push(
      await proveByRefutation(ctx, 'alps_age_layer_isolation', (c) => {
        const age = c.Int.const('age');
        const capLayer = c.Int.const('capLayer');
        const ageOld = c.Int.const('ageOld');
        const capYoung = c.Int.const('capYoung');
        const staysInLayer = age.le(capLayer);
        const competesInYoung = ageOld.le(capYoung);
        return c.Or(
          c.And(capLayer.ge(0), age.gt(capLayer), staysInLayer),
          c.And(
            capYoung.ge(0),
            capLayer.ge(capYoung),
            ageOld.gt(capLayer),
            competesInYoung
          )
        );
      })
    );

    // 9. shinka_parent_weight_decay_monotone: n2 > n1 >= 0 => 0 < 1/(1+n2) < 1/(1+n1)
    results.push(
      await proveByRefutation(ctx, 'shinka_parent_weight_decay_monotone', (c) => {
        const n1 = c.Real.const('n1');
        const n2 = c.Real.const('n2');
        const one = c.Real.val(1);
        const w1 = one.div(one.add(n1));
        const w2 = one.div(one.add(n2));
        return c.And(
          n1.ge(0),
          n2.gt(n1),
          c.Not(c.And(w2.lt(w1), w2.gt(0), w1.gt(0)))
        );
      })
    );

    // 10. mmas_evaporation_floor_positive: max(tauMin, w * (1 - rho)) >= tauMin > 0
    results.push(
      await proveByRefutation(ctx, 'mmas_evaporation_floor_positive', (c) => {
        const tauMin = c.Real.const('tauMin');
        const rho = c.Real.const('rho');
        const w = c.Real.const('w');
        const evaporated = w.mul(c.Real.val(1).sub(rho));
        const nextTau = c.If(evaporated.ge(tauMin), evaporated, tauMin);
        return c.And(
          tauMin.gt(0),
          rho.gt(0),
          rho.lt(1),
          w.ge(0),
          c.Not(c.And(nextTau.ge(tauMin), nextTau.gt(0)))
        );
      })
    );

    // 11. asha_rung_survival_monotone: n >= 2, eta >= 2 => 1 <= max(1, floor(n / eta)) < n
    results.push(
      await proveByRefutation(ctx, 'asha_rung_survival_monotone', (c) => {
        const n = c.Int.const('n');
        const eta = c.Int.const('eta');
        const q = n.div(eta);
        const k = c.If(q.ge(1), q, c.Int.val(1));
        return c.And(
          n.ge(2),
          eta.ge(2),
          c.Not(c.And(k.ge(1), k.lt(n)))
        );
      })
    );

    // 12. tempering_better_hot_always_accepted: (beta_low - beta_high)*(E_cold - E_hot) > 0 => min(1, exp(...)) == 1
    results.push(
      await proveByRefutation(ctx, 'tempering_better_hot_always_accepted', (c) => {
        const eHot = c.Real.const('E_hot');
        const eCold = c.Real.const('E_cold');
        const betaLow = c.Real.const('beta_low');
        const betaHigh = c.Real.const('beta_high');
        const expVal = c.Real.const('exp_val');
        const exponent = betaLow.sub(betaHigh).mul(eCold.sub(eHot));
        const expMonotoneAxiom = c.Implies(exponent.gt(0), expVal.gt(1));
        const acceptProb = c.If(expVal.le(1), expVal, c.Real.val(1));
        return c.And(
          eHot.lt(eCold),
          betaLow.gt(betaHigh),
          betaHigh.gt(0),
          expMonotoneAxiom,
          c.Not(c.And(exponent.gt(0), acceptProb.eq(1)))
        );
      })
    );

    // 13. ring_island_no_self_migration: M >= 2, 0 <= i < M => (i + 1) mod M != i
    results.push(
      await proveByRefutation(ctx, 'ring_island_no_self_migration', (c) => {
        const m = c.Int.const('M');
        const i = c.Int.const('i');
        const neighbor = i.add(1).mod(m);
        return c.And(m.ge(2), i.ge(0), i.lt(m), neighbor.eq(i));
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
