import { Kysely } from "kysely";
import { KyselyPool } from "../../../shared/infrastructure/KyselyPool.js";
import type { MembershipDatabase } from "./DatabaseTypes.js";
import { currentMembershipTransaction } from "./context.js";

export function getDb(): Kysely<MembershipDatabase> {
  return currentMembershipTransaction() || KyselyPool.getDb<MembershipDatabase>("membership");
}
