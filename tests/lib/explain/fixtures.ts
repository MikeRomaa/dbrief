import { readFileSync } from "node:fs";

import { type Plan, parsePlan } from "@/lib/explain/plan";

/**
 * Plans written by the PostgreSQL and SQLite explain tests in `dbrief-core`
 * (`DBRIEF_WRITE_FIXTURES=1 cargo test -p dbrief-core explain`), so they come from real servers.
 */
export interface Fixture {
    engine: "postgres" | "sqlite";
    analyze: boolean;
    verbose: boolean;
    sql: string;
    plan: unknown;
}

export function fixture(name: string): Fixture {
    const url = new URL(`./fixtures/${name}.json`, import.meta.url);
    return JSON.parse(readFileSync(url, "utf8")) as Fixture;
}

export function fixturePlan(name: string): Plan {
    const f = fixture(name);
    return parsePlan(JSON.stringify(f.plan), f.engine, f.analyze, f.verbose);
}

/** A small hand-made PostgreSQL plan, for cases no fixture has. */
export function handPlan(root: Record<string, unknown>, top: Record<string, unknown> = {}, analyzed = true): Plan {
    return parsePlan(JSON.stringify([{ Plan: root, ...top }]), "postgres", analyzed);
}
