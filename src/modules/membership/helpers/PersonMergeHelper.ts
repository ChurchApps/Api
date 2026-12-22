import type { AuthenticatedUser } from "@churchapps/apihelper";
import { FileStorageHelper } from "@churchapps/apihelper";
import { withChurchTransaction } from "../../../shared/infrastructure/ChurchTransaction.js";
import { KyselyPool, type DynamicDatabase } from "../../../shared/infrastructure/KyselyPool.js";
import { PersonReferenceMover, type PersonMerge, type PersonMergeCounts } from "../../../shared/infrastructure/PersonReferenceMover.js";
import { getAttendanceModuleGateway, getContentModuleGateway, getDoingModuleGateway, getGivingModuleGateway, getMessagingModuleGateway } from "../../../shared/modules/index.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import type { GroupMember, Person, UserChurch } from "../models/index.js";
import type { Repos } from "../repositories/index.js";
import { PersonHelper } from "./PersonHelper.js";
import { UserChurchHelper } from "./UserChurchHelper.js";

export interface PersonMergeRequest {
  winnerId: string;
  loserId: string;
  // The kept person's fields as resolved in the dialog. Left out, the stored ones stay.
  person?: Partial<Person>;
  // Forms the caller manages, whose per-person access may follow the merge.
  managedFormIds: string[];
  ipAddress?: string;
}

export interface PersonMergeResult {
  id: string;
  removedId: string;
  // More than one login now opens the kept person.
  sharedLogin: boolean;
}

type PersonRow = Person & { email?: string; displayName?: string; smsOptedOut?: boolean | null; removed?: boolean };
type OAuthTable = "oAuthTokens" | "oAuthCodes" | "oAuthDeviceCodes";

interface Outcome {
  winner: Person;
  loser: PersonRow;
  takesLoserPhoto: boolean;
  householdMembers: PersonRow[];
  droppedMemberships: GroupMember[];
  donations: { id?: string }[];
}

export class PersonMergeNotFound extends Error {}

const OAUTH_TABLES: OAuthTable[] = ["oAuthTokens", "oAuthCodes", "oAuthDeviceCodes"];
const EMIT_BATCH = 10;
const DONATION_EMIT_MS = 8000;

export class PersonMergeHelper {
  // Everything in the church's own file commits or rolls back together. The login links live in the shared directory,
  // so they change last before the commit and are put back if it fails. Files, webhooks and new links follow it.
  public static async merge(repos: Repos, au: AuthenticatedUser, request: PersonMergeRequest): Promise<PersonMergeResult> {
    const { winnerId, loserId } = request;
    const churchId = au.churchId;
    const directory = KyselyPool.getDb<DynamicDatabase>("membership");
    const links = await directory.selectFrom("userChurches").selectAll().where("churchId", "=", churchId).where("personId", "in", [winnerId, loserId]).execute() as unknown as UserChurch[];
    const loserLinks = links.filter((l) => l.personId === loserId);
    const winnerLinks = links.filter((l) => l.personId === winnerId);
    const userIds = [...new Set(links.map((l) => l.userId))];

    let linksChanged = false;
    let outcome: Outcome;
    try {
      outcome = await withChurchTransaction(
        () => this.moveRecords(repos, au, request, { users: userIds, movedUsers: loserLinks.map((l) => l.userId) }),
        async () => {
          linksChanged = loserLinks.length > 0;
          for (const link of loserLinks) {
            // The same user signed in as both: one membership is enough.
            const same = winnerLinks.find((l) => l.userId === link.userId);
            if (!same) {
              await directory.updateTable("userChurches").set({ personId: winnerId }).where("churchId", "=", churchId).where("id", "=", link.id).execute();
              continue;
            }
            for (const table of OAUTH_TABLES) await directory.updateTable(table).set({ userChurchId: same.id }).where("userChurchId", "=", link.id).execute();
            await directory.deleteFrom("userChurches").where("churchId", "=", churchId).where("id", "=", link.id).execute();
          }
        }
      );
    } catch (e) {
      // A lost reply can hide a commit that did happen; only a person who is still there needs the login back.
      if (linksChanged && await repos.person.load(churchId, loserId).catch((): null => null)) await this.restoreLinks(churchId, loserLinks);
      throw e;
    }
    await this.afterCommit(repos, churchId, winnerId, loserId, outcome);
    return { id: winnerId, removedId: loserId, sharedLogin: userIds.length > 1 };
  }

  private static async restoreLinks(churchId: string, loserLinks: UserChurch[]) {
    const directory = KyselyPool.getDb<DynamicDatabase>("membership");
    for (const link of loserLinks) {
      const result = await directory.updateTable("userChurches").set({ personId: link.personId }).where("churchId", "=", churchId).where("id", "=", link.id).executeTakeFirst();
      if (!Number(result?.numUpdatedRows ?? 0)) await directory.insertInto("userChurches").values({ ...link }).execute();
    }
  }

  private static async moveRecords(repos: Repos, au: AuthenticatedUser, request: PersonMergeRequest, logins: { users: string[]; movedUsers: string[] }): Promise<Outcome> {
    const { winnerId, loserId } = request;
    const churchId = au.churchId;
    const winnerRow = await repos.person.load(churchId, winnerId) as PersonRow;
    const loser = await repos.person.load(churchId, loserId) as PersonRow;
    if (!winnerRow || !loser) throw new PersonMergeNotFound();
    const stored: Person = repos.person.convertToModel(churchId, winnerRow);

    const winner: Person = { ...stored, ...request.person, id: winnerId, churchId, householdId: winnerRow.householdId };
    winner.name = { ...stored.name, ...request.person?.name };
    winner.contactInfo = { ...stored.contactInfo, ...request.person?.contactInfo };
    // The photo file is keyed by person id, so choosing the other person's photo means taking over the file.
    const loserPhoto = `/${churchId}/membership/people/${loserId}.png`;
    const takesLoserPhoto = !!loser.photoUpdated && (request.person?.photo ? String(request.person.photo).includes(loserPhoto) : !winnerRow.photoUpdated);
    winner.photo = undefined;
    winner.photoUpdated = winnerRow.photoUpdated;
    // An opt-out given on either profile is the same human's.
    winner.optedOut = !!(winner.optedOut || winnerRow.optedOut || loser.optedOut);
    winner.disablePrivateMessages = !!(winner.disablePrivateMessages || winnerRow.disablePrivateMessages || loser.disablePrivateMessages);

    const merge: PersonMerge = { churchId, winnerId, loserId, winnerName: PersonHelper.getDisplayNameFromPerson(winner), loserName: loser.displayName || "" };
    const households = loser.householdId && winnerRow.householdId && loser.householdId !== winnerRow.householdId
      ? { winner: winnerRow.householdId, loser: loser.householdId }
      : undefined;
    const messaging = await getMessagingModuleGateway().mergePerson(merge, { winner: winnerRow.conversationId, loser: loser.conversationId });
    const giving = await getGivingModuleGateway().mergePerson(merge);
    const counts: Record<string, PersonMergeCounts> = {
      messaging: { moved: messaging.moved, dropped: messaging.dropped },
      attendance: await getAttendanceModuleGateway().mergePerson(merge),
      giving: { moved: giving.moved, dropped: giving.dropped },
      doing: await getDoingModuleGateway().mergePerson(merge),
      content: await getContentModuleGateway().mergePerson(merge, households)
    };
    const membership = await this.mergeMembership(repos, merge, households, request.managedFormIds);
    counts.membership = membership.counts;

    winner.conversationId = messaging.conversationId || winnerRow.conversationId || loser.conversationId;
    await repos.person.save(winner);
    if (loser.smsOptedOut) await repos.person.updateSmsOptedOut(churchId, winnerId, true);

    await repos.auditLog.create({
      churchId,
      userId: au.id,
      category: "person",
      action: "person_merged",
      entityType: "person",
      entityId: winnerId,
      details: JSON.stringify({ removedId: loserId, removedName: loser.displayName, movedLogins: logins.movedUsers, logins: logins.users, householdMembersMoved: membership.householdMembers.map((p) => p.id), counts }),
      ipAddress: request.ipAddress,
      module: "membership"
    });
    // Last, so that without a transaction a failure leaves the person in place and the merge can be repeated.
    await KyselyPool.getDb<DynamicDatabase>("membership").updateTable("people").set({ removed: true, conversationId: null })
      .where("churchId", "=", churchId).where("id", "=", loserId).execute();
    return { winner, loser, takesLoserPhoto, donations: giving.donations, householdMembers: membership.householdMembers, droppedMemberships: membership.droppedMemberships };
  }

  private static async mergeMembership(repos: Repos, merge: PersonMerge, households: { winner: string; loser: string } | undefined, managedFormIds: string[]) {
    const db = KyselyPool.getDb<DynamicDatabase>("membership");
    const { churchId, winnerId, loserId } = merge;
    const mover = new PersonReferenceMover(db, merge);

    const droppedMemberships: GroupMember[] = [];
    await mover.move("groupMemberHistory", "personId");
    await mover.moveUnique<GroupMember & { id: string }>("groupMembers", "personId", ["groupId"], {}, async (kept, dropped) => {
      if (dropped.leader && !kept.leader) {
        kept.leader = true;
        await db.updateTable("groupMembers").set({ leader: true }).where("churchId", "=", churchId).where("id", "=", kept.id).execute();
      }
      droppedMemberships.push(dropped);
      // Two people joined and one is left, so the group's joined/left counts still add up.
      await repos.groupMemberHistory.log(churchId, dropped.groupId, winnerId, "left");
    });
    await mover.moveUnique("groupJoinRequests", "personId", ["groupId"], { status: "pending" });
    await mover.move("groupJoinRequests", "personId");
    await mover.move("groupJoinRequests", "decidedBy");

    await mover.move("formSubmissions", "contentId", { contentType: "person" });
    await mover.move("formSubmissions", "submittedBy");
    await mover.move("formSubmissions", "revisedBy");
    await mover.moveUnique("customFieldValues", "entityId", ["fieldId"], { entityType: "person" });
    await mover.moveUnique("personFieldValues", "personId", ["fieldId"]);
    await mover.moveUnique("listMembers", "personId", ["listId"]);
    await mover.move("lists", "createdByPersonId");
    // Access to a form follows only when the caller could grant it; otherwise the row stays on the removed person, unused.
    for (const contentId of managedFormIds) await mover.moveUnique("memberPermissions", "memberId", ["contentType"], { contentId });
    await mover.move("notes", "contentId", { contentType: "person" });
    await mover.move("notes", "addedBy");
    await mover.moveUnique("visibilityPreferences", "personId", []);
    await mover.move("apiKeys", "personId");
    await mover.move("householdPickupPeople", "personId");

    let householdMembers: PersonRow[] = [];
    if (households) {
      await db.updateTable("householdPickupPeople").set({ householdId: households.winner })
        .where("churchId", "=", churchId).where("householdId", "=", households.loser).execute();
      const inHousehold = await repos.person.loadByHousehold(churchId, households.loser) as PersonRow[];
      householdMembers = inHousehold.filter((p) => p.id !== loserId && p.id !== winnerId);
      if (householdMembers.length > 0) await repos.person.updateFieldsByIds(churchId, householdMembers.map((p) => p.id!), { householdId: households.winner });
      householdMembers.forEach((p) => { p.householdId = households.winner; });
    }
    return { counts: mover.counts(), droppedMemberships, householdMembers };
  }

  // The merge is done by now: nothing here may turn it into a failure.
  private static async afterCommit(repos: Repos, churchId: string, winnerId: string, loserId: string, outcome: Outcome) {
    const { winner, loser } = outcome;
    if (outcome.takesLoserPhoto) {
      await this.attempt("photo", async () => {
        const folder = `/${churchId}/membership/people/`;
        await FileStorageHelper.move(folder + loserId + ".png", folder + winnerId + ".png");
        winner.photoUpdated = new Date();
        await repos.person.updateFieldsByIds(churchId, [winnerId], { photoUpdated: winner.photoUpdated });
      });
    }
    winner.photo = PersonHelper.getPhotoPath(churchId, winner);
    await this.attempt("live connections", async () => {
      await KyselyPool.getDb<DynamicDatabase>("messaging").updateTable("connections").set({ personId: winnerId }).where("churchId", "=", churchId).where("personId", "=", loserId).execute();
    });
    await this.attempt("unused households", () => repos.household.deleteUnused(churchId));
    const email = winner.contactInfo?.email;
    if (email) await this.attempt("login link", () => UserChurchHelper.createForPersonEmailUpdate(churchId, winnerId, email));

    await WebhookDispatcher.emit(churchId, "person.updated", winner);
    for (const member of outcome.householdMembers) {
      await WebhookDispatcher.emit(churchId, "person.updated", { ...repos.person.convertToModel(churchId, member), churchId, email: member.email });
    }
    for (const membership of outcome.droppedMemberships) await WebhookDispatcher.emit(churchId, "group.member.removed", membership);
    await WebhookDispatcher.emit(churchId, "person.destroyed", { id: loserId, churchId, email: loser.email });
    // A long giving history must not run the request into its timeout after the merge has already succeeded.
    const deadline = Date.now() + DONATION_EMIT_MS;
    for (let i = 0; i < outcome.donations.length; i += EMIT_BATCH) {
      if (Date.now() > deadline) {
        console.warn(`Person merge ${loserId} -> ${winnerId}: skipped donation.updated for ${outcome.donations.length - i} donations`);
        break;
      }
      await Promise.all(outcome.donations.slice(i, i + EMIT_BATCH).map((d) => WebhookDispatcher.emit(churchId, "donation.updated", { ...d, personId: winnerId })));
    }
  }

  private static async attempt(step: string, action: () => Promise<unknown>) {
    try {
      await action();
    } catch (e) {
      console.error("Person merge follow-up failed:", step, e);
    }
  }
}
