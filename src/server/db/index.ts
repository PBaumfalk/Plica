import "server-only";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { config } from "../config";
import * as schema from "./schema";

const g = globalThis as unknown as { __plicaSql?: postgres.Sql };

function client() {
  // Im Dev-Modus über Hot-Reloads hinweg wiederverwenden.
  // idle_in_transaction_session_timeout: Hängt eine Transaktion (etwa weil der Pool erschöpft ist und
  // der Code auf eine zweite Verbindung wartet), beendet Postgres die Sitzung nach 60 s und gibt die
  // Verbindung frei – statt die App bis zum Neustart zu blockieren. Keine Transaktion in PLICA wartet
  // absichtlich so lange auf etwas außerhalb der Datenbank.
  g.__plicaSql ??= postgres(config().DATABASE_URL, { max: 10, idle_timeout: 30, connect_timeout: 30, connection: { idle_in_transaction_session_timeout: 60_000 }, onnotice: () => {} });
  return g.__plicaSql;
}

export const db = drizzle({ client: client(), schema });
export type DB = typeof db;
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
export { schema };
