import { describe, expect, it, vi } from "vitest";

import openingSquad from "./data/opening-squad.json";
import inputs from "./data/season-inputs.json";
import { fixtureEvidenceAt } from "./state/fixture-evidence";
import { rebuildSquad } from "./state/squad-rebuild";
import {
  bestElevenPoints,
  bonusPointsAtEvent,
  defconPointsAtEvent,
  fixtureAtEvent,
  isBuyEligibleAtEvent,
  lookaheadPointsFor,
  marketCarryWeight,
  marketValueAtEvent,
  solveSeason,
  SEASON_EVENTS,
  SEASON_PLAYERS,
  type SolverPlayer,
} from "./state/season-solver";

/**
 * The season solver runs in the browser against the manager's own state, so
 * there is no offline artifact to inspect afterwards. These check it produces a
 * legal season from a realistic start, and that the chaining actually chains.
 */

function openingStart() {
  const byCode = new Map(SEASON_PLAYERS.map((player) => [player.code, player]));
  const squad = openingSquad.picks
    .map((pick) => byCode.get(pick.code))
    .filter((player): player is NonNullable<typeof player> => Boolean(player))
    .map((player) => ({
      elementId: player.id,
      sellingPriceTenths: player.priceTenths,
    }));

  return {
    squad,
    bankTenths: 0,
    availableFreeTransfers: 1,
    fromEvent: SEASON_EVENTS[0] as number,
    assumed: [],
  };
}

/**
 * A full season solve is tens of seconds under vitest, not milliseconds,
 * against a 5s default.
 *
 * This is deliberately far above any measurement the suite makes. The speed
 * assertion below is a ratio and is load-independent by construction; the
 * timeout is wall-clock and is not, so it must never be the thing that decides
 * the test. Measured here: one 38-gameweek solve takes about 30s under vitest
 * on a loaded Windows laptop and about 7s on an idle desktop, and the file runs
 * roughly three solves' worth in total.
 */
const SOLVE_TIMEOUT = 120_000;

/** One full season solve, shared. Each is a few seconds; eight is a slow suite. */
let cached: ReturnType<typeof solveSeason> extends Generator<infer T>
  ? T[] | null
  : never = null;

function season() {
  cached ??= [...solveSeason(openingStart())];
  return cached;
}

describe("season inputs artifact", () => {
  it("blocks buying a new club arrival through his first gameweek", () => {
    const player = {
      ...SEASON_PLAYERS[0]!,
      recentClubChange: {
        from: "EVE",
        to: "MCI",
        detectedAt: "2026-09-04T06:58:57Z",
        avoidUntilEvent: 3,
      },
    };

    expect(isBuyEligibleAtEvent(player, 3)).toBe(false);
    expect(isBuyEligibleAtEvent(player, 4)).toBe(true);
  });

  it("aligns every fixture-evidence row to its published event index", () => {
    for (const club of Object.keys(inputs.fixtureLadder)) {
      for (const [index, event] of inputs.events.entries()) {
        const evidence = fixtureEvidenceAt(club, index);
        if (evidence !== null) expect(evidence.event, club).toBe(event);
      }
    }
  });

  it("decays a quoted market deviation with a two-gameweek half-life", () => {
    expect(marketCarryWeight(0, 0, 2)).toBe(1);
    expect(marketCarryWeight(1, 0, 2)).toBeCloseTo(Math.SQRT1_2);
    expect(marketCarryWeight(2, 0, 2)).toBe(0.5);
    expect(marketCarryWeight(8, 0, 2)).toBeCloseTo(0.0625);
    expect(marketCarryWeight(0, 1, 2)).toBe(0);
  });

  it("carries the quote fully now and fades it toward history later", () => {
    expect(marketValueAtEvent(10, 4, 0, 0, 2)).toBe(10);
    expect(marketValueAtEvent(10, 4, 2, 0, 2)).toBe(7);
    expect(marketValueAtEvent(10, 4, 8, 0, 2)).toBeCloseTo(4.375);
  });

  it("uses a fixture BPS override instead of adding it to historical bonus", () => {
    expect(bonusPointsAtEvent(0.6, 1, 1.4)).toBe(1.4);
  });

  it("keeps historical bonus when no BPS override was published", () => {
    expect(bonusPointsAtEvent(0.6, 2, undefined)).toBe(1.2);
  });

  it("raises DefCon under pressure without exceeding its two-point route", () => {
    const adjusted = defconPointsAtEvent(0.8, 1.8, 1);

    expect(adjusted).toBeGreaterThan(0.8);
    expect(adjusted).toBeLessThan(2);
  });

  it("carries a fixture ladder for every club a player belongs to", () => {
    const clubs = new Set(SEASON_PLAYERS.map((player) => player.club));
    for (const club of clubs) {
      expect(inputs.fixtureLadder).toHaveProperty(club);
    }
  });

  it("has one ladder rung per gameweek", () => {
    for (const [club, ladder] of Object.entries(inputs.fixtureLadder)) {
      expect(ladder.defensive, club).toHaveLength(inputs.events.length);
      expect(ladder.attacking, club).toHaveLength(inputs.events.length);
    }
  });

  it("ships a deadline for every gameweek", () => {
    expect(inputs.deadlines).toHaveLength(inputs.events.length);
    for (const deadline of inputs.deadlines) {
      expect(Number.isNaN(Date.parse(deadline))).toBe(false);
    }
  });

  it("contains every player in the published opening squad", () => {
    // The browser solve starts from that squad. A cheap bench enabler is picked
    // for what he costs, not what he scores, so a top-forty-by-points pool drops
    // him and the solve begins with fourteen men and a validation error.
    const codes = new Set(SEASON_PLAYERS.map((player) => player.code));
    const absent = openingSquad.picks.filter((pick) => !codes.has(pick.code));

    expect(absent.map((pick) => pick.name)).toEqual([]);
  });

  it("rates the archived opening squad over the current five-gameweek run", () => {
    const byCode = new Map(
      SEASON_PLAYERS.map((player) => [player.code, player]),
    );

    for (const pick of openingSquad.picks) {
      const player = byCode.get(pick.code);
      expect(player, pick.name).toBeDefined();
      const fixtures = Array.from({ length: 5 }, (_, index) =>
        fixtureAtEvent(player!, index),
      );
      const fixtureCount = fixtures.reduce(
        (total, fixture) => total + (fixture?.opponents.length ?? 0),
        0,
      );
      const points = fixtures.reduce(
        (total, fixture) => total + (fixture?.points ?? 0),
        0,
      );
      expect(fixtureCount, pick.name).toBeGreaterThan(0);
      expect(Number.isFinite(points), pick.name).toBe(true);
    }
  });
});

describe("solveSeason", () => {
  it("caps assumed selling prices at the published squad value", () => {
    const base = openingStart();
    const start = {
      ...base,
      squad: base.squad.map((held) => ({
        ...held,
        sellingPriceTenths: held.sellingPriceTenths + 5,
      })),
      teamValueTenths: 1_000,
      assumed: ["selling_prices" as const],
    };

    const first = solveSeason(start).next().value;

    expect(first).toBeDefined();
    expect(first?.budgetBeforeTenths).toBe(1_000);
  });

  it(
    "uses the free transfer on a ruled-out incumbent",
    async () => {
      const start = openingStart();
      const heldIds = new Set(start.squad.map((held) => held.elementId));
      const players = SEASON_PLAYERS.filter((player) =>
        heldIds.has(player.id),
      ).map((player) => ({
        ...player,
        priceTenths: 50,
        basePoints: player.position === "FWD" ? 10 : 2,
        routes: { appearance: 2, attacking: player.position === "FWD" ? 8 : 0 },
        startRate: 1,
        availabilityStatus: "a",
        chanceOfPlaying: 100,
        recentClubChange: undefined,
      }));
      const injured = players.find((player) => player.position === "FWD")!;
      const replacement = {
        ...injured,
        id: Math.max(...SEASON_PLAYERS.map((player) => player.id)) + 1,
        code: Math.max(...SEASON_PLAYERS.map((player) => player.code)) + 1,
        basePoints: 5,
        routes: { appearance: 2, attacking: 3 },
      };
      Object.assign(injured, {
        basePoints: 0,
        routes: { appearance: 0, attacking: 0 },
        startRate: 0,
        availabilityStatus: "i",
        chanceOfPlaying: 0,
      });
      start.squad = start.squad.map((held) => ({
        ...held,
        sellingPriceTenths: 50,
      }));
      vi.resetModules();
      vi.doMock("./data/season-inputs.json", () => ({
        default: {
          ...inputs,
          events: [start.fromEvent],
          players: [...players, replacement],
          bonusOverrides: {},
          marketCarry: { ...inputs.marketCarry, players: {} },
          opponents: Object.fromEntries(
            Object.keys(inputs.opponents).map((club) => [club, [["TEST (H)"]]]),
          ),
        },
      }));
      try {
        const solver = await import("./state/season-solver");
        const opener = solver.solveSeason(start).next().value;

        expect(opener).toBeDefined();
        expect(opener?.transfersOut).toContainEqual(
          expect.objectContaining({ id: injured.id, availabilityStatus: "i" }),
        );
        expect(opener?.transfersIn).toContainEqual(
          expect.objectContaining({ id: replacement.id }),
        );
        expect(opener?.paidTransfers).toBe(0);
      } finally {
        vi.doUnmock("./data/season-inputs.json");
        vi.resetModules();
      }
    },
    SOLVE_TIMEOUT,
  );

  it(
    "gives the armband to the current-gameweek leaders in the XI",
    () => {
      const opener = season()[0];
      expect(opener).toBeDefined();
      const ranked = [...(opener?.starters ?? [])]
        .filter(
          (player) => player.position === "MID" || player.position === "FWD",
        )
        .sort(
          (left, right) =>
            (opener?.expected[String(right.code)] ?? 0) -
            (opener?.expected[String(left.code)] ?? 0),
        );

      expect(opener?.captain.id).toBe(ranked[0]?.id);
      expect(opener?.viceCaptain.id).toBe(ranked[1]?.id);
    },
    SOLVE_TIMEOUT,
  );

  it(
    "plans every gameweek from the one it was given",
    () => {
      const solved = season();

      expect(solved).toHaveLength(SEASON_EVENTS.length);
      expect(solved.map((week) => week.event)).toEqual(SEASON_EVENTS);
    },
    SOLVE_TIMEOUT,
  );

  it("fields a legal squad in every gameweek", () => {
    for (const week of season()) {
      expect(week.starters).toHaveLength(11);
      expect(week.bench).toHaveLength(4);
      expect(
        new Set([...week.starters, ...week.bench].map((p) => p.id)).size,
      ).toBe(15);
      expect(week.starters.map((p) => p.id)).toContain(week.captain.id);
      expect(week.captain.id).not.toBe(week.viceCaptain.id);
      expect(["MID", "FWD"]).toContain(week.captain.position);
      expect(["MID", "FWD"]).toContain(week.viceCaptain.position);
      expect(week.starters.filter((p) => p.position === "GKP")).toHaveLength(1);
    }
  });

  it("never fields four players from one club", () => {
    for (const week of season()) {
      const counts = new Map<string, number>();
      for (const player of [...week.starters, ...week.bench]) {
        counts.set(player.club, (counts.get(player.club) ?? 0) + 1);
      }
      for (const [club, count] of counts) {
        expect(count, `${club} in gameweek ${week.event}`).toBeLessThanOrEqual(
          3,
        );
      }
    }
  });

  it("carries the squad forward instead of restarting it", () => {
    const solved = season();

    solved.forEach((week, index) => {
      const before = solved[index - 1];
      if (!before) return;

      const previous = new Set(
        [...before.starters, ...before.bench].map((p) => p.id),
      );
      for (const player of week.transfersOut)
        expect(previous).toContain(player.id);

      const expected = new Set(previous);
      for (const player of week.transfersOut) expected.delete(player.id);
      for (const player of week.transfersIn) expected.add(player.id);
      expect(
        new Set([...week.starters, ...week.bench].map((p) => p.id)),
      ).toEqual(expected);
    });
  });

  it("balances transfers and never spends money it does not have", () => {
    for (const week of season()) {
      expect(week.transfersIn).toHaveLength(week.transfersOut.length);
      expect(week.bankAfterTenths).toBeGreaterThanOrEqual(0);
      expect(week.freeTransfersBefore).toBeGreaterThanOrEqual(1);
      expect(week.freeTransfersBefore).toBeLessThanOrEqual(5);
    }
  });

  it(
    "starts from a mid-season gameweek when given one",
    () => {
      // Late enough that the solve is short. What is under test is that it
      // begins where the manager arrived and still runs to the end, which does
      // not need thirty weeks of solving to demonstrate.
      const start = { ...openingStart(), fromEvent: 33 };
      const solved = [...solveSeason(start)];

      // The whole reason this runs client-side: a manager arriving mid-season
      // has a squad nobody could have precomputed a plan for.
      expect(solved[0]?.event).toBe(33);
      expect(solved.at(-1)?.event).toBe(SEASON_EVENTS.at(-1));
      expect(solved[0]?.confidence).toBe("firm");
    },
    SOLVE_TIMEOUT,
  );

  it("degrades confidence with distance and never regains it", () => {
    const order = { firm: 0, projected: 1, provisional: 2 };
    const bands = season().map((week) => order[week.confidence]);

    bands.forEach((band, index) => {
      const previous = bands[index - 1];
      if (previous !== undefined) expect(band).toBeGreaterThanOrEqual(previous);
    });
  });

  it("refuses a gameweek that is not in the published season", () => {
    expect(() => [
      ...solveSeason({ ...openingStart(), fromEvent: 99 }),
    ]).toThrow(/not in the published season/);
  });

  it(
    "solves at a cost that stays roughly linear in the gameweeks asked for",
    () => {
      const eight = performance.now();
      const short = [...solveSeason({ ...openingStart(), fromEvent: 31 })];
      const shortMs = performance.now() - eight;

      const started = performance.now();
      const longer = [...solveSeason({ ...openingStart(), fromEvent: 20 })];
      const elapsed = performance.now() - started;

      expect(short).toHaveLength(8);
      expect(longer).toHaveLength(19);
      // A ratio, not a duration. The same assertion against the clock fails
      // whenever the suite's other workers are busy, which measures the machine
      // rather than the solver. Nineteen gameweeks against eight is 2.4x the
      // work, so anything under 6 is comfortably linear-ish; the full
      // thirty-eight used to be measured here and cost twenty seconds to prove
      // the same property.
      expect(elapsed / shortMs).toBeLessThan(6);
    },
    SOLVE_TIMEOUT,
  );
});

describe("chip squad valuation", () => {
  it("doubles the best midfielder or forward, not the highest-scoring defender", () => {
    const rows: [SolverPlayer["position"], number][] = [
      ["GKP", 20],
      ["GKP", 0],
      ["DEF", 19],
      ["DEF", 0],
      ["DEF", 0],
      ["DEF", 0],
      ["DEF", 0],
      ["MID", 8],
      ["MID", 7],
      ["MID", 0],
      ["MID", 0],
      ["MID", 0],
      ["FWD", 6],
      ["FWD", 0],
      ["FWD", 0],
    ];
    const positionId = { GKP: 1, DEF: 2, MID: 3, FWD: 4 } as const;
    const squad = rows.map(([position, points], index): SolverPlayer => ({
      id: 10_001 + index,
      code: 20_001 + index,
      name: `Player ${String(index + 1)}`,
      position,
      positionId: positionId[position],
      club: "ARS",
      teamId: 1,
      priceTenths: 50,
      basePoints: points,
      routes: { appearance: points },
      startRate: 1,
    }));

    expect(bestElevenPoints(squad, 0)).toBe(68);
  });
});

/**
 * A wildcard resets the long-term view. Five gameweeks is the right yardstick
 * for a squad you keep and the wrong one for a squad you have already decided
 * to throw away, so a player is valued only as far as the rebuild.
 */
describe("a committed rebuild", () => {
  const best = [...SEASON_PLAYERS].sort(
    (left, right) => right.basePoints - left.basePoints,
  )[0];

  it("stops paying for gameweeks the squad will not be around for", () => {
    expect(best).toBeDefined();
    expect(lookaheadPointsFor(best!, 0, 2)).toBeLessThan(
      lookaheadPointsFor(best!, 0),
    );
  });

  it("pays only the week itself on the last week before it", () => {
    const alone = fixtureAtEvent(best!, 1)?.points ?? 0;

    expect(lookaheadPointsFor(best!, 1, 2)).toBeCloseTo(alone, 6);
  });

  it("gives the whole run back from the rebuild onwards", () => {
    expect(lookaheadPointsFor(best!, 2, 2)).toBe(lookaheadPointsFor(best!, 2));
    expect(lookaheadPointsFor(best!, 5, 2)).toBe(lookaheadPointsFor(best!, 5));
  });

  it("leaves the run alone when nothing is committed", () => {
    expect(lookaheadPointsFor(best!, 0, undefined)).toBe(
      lookaheadPointsFor(best!, 0),
    );
  });

  it(
    "makes unlimited zero-cost changes and keeps the Wildcard squad",
    () => {
      const solved = [
        ...solveSeason({
          ...openingStart(),
          fromEvent: SEASON_EVENTS[0] as number,
          rebuildAtEvent: SEASON_EVENTS[0] as number,
        }),
      ];
      const wildcard = solved.find((week) => week.event === SEASON_EVENTS[0]);
      const following = solved.find((week) => week.event === SEASON_EVENTS[1]);

      expect(wildcard?.chip).toBe("Wildcard");
      expect(wildcard?.paidTransfers).toBe(0);
      expect(wildcard?.transferCostPoints).toBe(0);
      // How many players a rebuild swaps depends on the refreshed market data.
      expect(wildcard?.transfersIn.length).toBeGreaterThan(0);
      const wildcardSquad = new Set(
        [...(wildcard?.starters ?? []), ...(wildcard?.bench ?? [])].map(
          (player) => player.id,
        ),
      );
      for (const player of following?.transfersOut ?? []) {
        expect(wildcardSquad).toContain(player.id);
      }
    },
    SOLVE_TIMEOUT,
  );
});

describe("a committed Free Hit", () => {
  it(
    "applies the broad legal rental selected by chip planning and then restores",
    () => {
      // The first gameweek the published season still plans for. Naming 2
      // outright expired the moment the horizon moved past it.
      const start = {
        ...openingStart(),
        fromEvent: SEASON_EVENTS[0] as number,
      };
      // Rebuilt against what this squad is actually worth. A flat 100.0m
      // happened to be affordable for the gameweek this test used to name; it
      // is not a budget the opening fifteen has at every gameweek.
      const budget =
        start.squad.reduce(
          (total, player) => total + player.sellingPriceTenths,
          0,
        ) + start.bankTenths;
      const target = rebuildSquad(SEASON_EVENTS[0] as number, budget, 1);
      expect(target).not.toBeNull();
      const targetIds = target?.squad.map((player) => player.id) ?? [];
      const solved = [
        ...solveSeason({
          ...start,
          freeHitPlans: [
            { event: SEASON_EVENTS[0] as number, squadElementIds: targetIds },
          ],
        }),
      ];
      const hit = solved.find((week) => week.event === SEASON_EVENTS[0]);
      const following = solved.find((week) => week.event === SEASON_EVENTS[1]);
      const startingIds = new Set(
        start.squad.map((player) => player.elementId),
      );
      const expectedChanges = targetIds.filter(
        (elementId) => !startingIds.has(elementId),
      ).length;

      expect(hit?.chip).toBe("Free Hit");
      expect(
        [...(hit?.starters ?? []), ...(hit?.bench ?? [])]
          .map((player) => player.id)
          .sort(),
      ).toEqual([...targetIds].sort());
      expect(hit?.transfersIn).toHaveLength(expectedChanges);
      expect(expectedChanges).toBeGreaterThan(1);
      expect(hit?.paidTransfers).toBe(0);
      expect(hit?.transferCostPoints).toBe(0);
      expect(hit?.revertsAfter).toBe(true);
      expect(hit?.revertsTo?.map((player) => player.id).sort()).toEqual(
        start.squad.map((player) => player.elementId).sort(),
      );
      expect(following?.freeTransfersBefore).toBe(1);
    },
    SOLVE_TIMEOUT,
  );

  it(
    "models the chip even when the best rental overlaps the held squad",
    () => {
      const solved = [
        ...solveSeason({
          ...openingStart(),
          fromEvent: SEASON_EVENTS[0] as number,
          freeHitAtEvent: SEASON_EVENTS[0] as number,
        }),
      ];
      const hitIndex = solved.findIndex((week) => week.chip === "Free Hit");
      expect(hitIndex).toBeGreaterThanOrEqual(0);
      expect(solved[hitIndex]?.revertsAfter).toBe(true);
    },
    SOLVE_TIMEOUT,
  );

  it(
    "restores the squad and resets the following week to one free transfer",
    () => {
      const start = openingStart();
      const solved = [
        ...solveSeason({
          ...start,
          fromEvent: SEASON_EVENTS[0] as number,
          availableFreeTransfers: 5,
          freeHitAtEvent: SEASON_EVENTS[0] as number,
        }),
      ];
      const hit = solved.find((week) => week.chip === "Free Hit");
      expect(hit).toBeDefined();
      const following = solved.find((week) => week.event === SEASON_EVENTS[1]);

      expect(hit?.revertsTo?.map((player) => player.code).sort()).toEqual(
        start.squad
          .map(
            (player) =>
              SEASON_PLAYERS.find((known) => known.id === player.elementId)
                ?.code,
          )
          .filter((code): code is number => code !== undefined)
          .sort(),
      );
      expect(following?.freeTransfersBefore).toBe(1);
    },
    SOLVE_TIMEOUT,
  );

  it("refuses two unlimited-transfer chips in one gameweek", () => {
    expect(() => [
      ...solveSeason({
        ...openingStart(),
        fromEvent: 6,
        freeHitAtEvent: 6,
        rebuildAtEvent: 6,
      }),
    ]).toThrow("cannot be played in the same gameweek");
  });
});
