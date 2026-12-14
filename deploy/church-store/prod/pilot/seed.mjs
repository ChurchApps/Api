import assert from "node:assert/strict";
import identity from "./identity.cjs";
const { church, user, role, person, email } = identity;

export async function seed(call, layout) {
  const run = async (op, data = {}) => {
    const reply = await call({ church, op, ...data });
    assert(reply.ok && reply.church === church, "Pilot SQLite " + op);
    return reply;
  };
  // The worker links a new file exclusively. A retry must verify the old file.
  await call({ church, op: "create", layout });
  const { id: tx } = await run("begin");
  assert(tx);
  const query = (sql, args) => run("query", { tx, sql, args, module: "membership" });
  try {
    const people = await query("SELECT id,email FROM people WHERE churchId=? LIMIT 2", [church]);
    if (!people.rows.length) {
      await query(
        "INSERT INTO people(id,churchId,email,firstName,lastName,displayName,membershipStatus,removed,dateAdded) VALUES (?,?,?,'Internal','Pilot','Internal Pilot','Visitor',0,now())",
        [person, church, email],
      );
      await query("INSERT INTO roles(id,churchId,name) VALUES (?,?,'Internal operator')", [role, church]);
      await query(
        "INSERT INTO roleMembers(id,churchId,roleId,userId,addedBy,dateAdded) VALUES ('Aph6cqspKJX',?,?,?,?,now())",
        [church, role, user, user],
      );
      for (const [id, api, resource, action] of [
        ["CYOYr98qqVZ", "MembershipApi", "People", "View"],
        ["X4vFHTWyG49", "AttendanceApi", "Services", "Edit"],
      ])
        await query("INSERT INTO rolePermissions(id,churchId,roleId,apiName,contentType,action) VALUES (?,?,?,?,?,?)", [
          id,
          church,
          role,
          api,
          resource,
          action,
        ]);
    } else assert(people.rows.length === 1 && people.rows[0].id === person && people.rows[0].email === email);
    assert(
      (await query("SELECT id FROM rolePermissions WHERE churchId=? AND roleId=?", [church, role])).rows.length === 2,
    );
    await run("commit", { tx });
  } catch (e) {
    await run("rollback", { tx });
    throw e;
  }
}
