import { inPilot, reservedPilot } from "../../../shared/infrastructure/demo/productionPilot.js";
import { Repos } from "../repositories/index.js";
import { RepoManager } from "../../../shared/infrastructure/index.js";
import { Household, Person, UserChurch } from "../models/index.js";
import { AuthenticatedUser } from "../auth/index.js";
import { Permissions } from "../../../shared/helpers/index.js";
import { FileStorageHelper, PersonHelper as BasePersonHelper } from "@churchapps/apihelper";
import { SsoHelper } from "./SsoHelper.js";
import { PersonEmailMatcher } from "./PersonEmailMatcher.js";
import { MembershipStatusHelper } from "./MembershipStatusHelper.js";
import type { GuestMember, GuestRegistration } from "./GuestRegistrationHelper.js";
import { WebhookDispatcher } from "../../../shared/webhooks/WebhookDispatcher.js";
import { getAttendanceModuleGateway, getMessagingModuleGateway } from "../../../shared/modules/index.js";
import type { Selectable } from "kysely";
import type { MembershipDatabase } from "../db/DatabaseTypes.js";

type PeopleRow = Selectable<MembershipDatabase["people"]>;

export class PersonHelper extends BasePersonHelper {
  private static async repos(): Promise<Repos> {
    return await RepoManager.getRepos<Repos>("membership");
  }
  public static async getPerson(churchId: string, email: string, firstName: string, lastName: string, canEdit: boolean, allowRestore = true, userId?: string) {
    const repos = await this.repos();
    // searchEmail hides removed people, so a caller without allowRestore never even loads a deleted
    // person - it creates a fresh one instead. Only the restoring path looks at removed rows.
    const normalized = (email || "").trim().toLowerCase();
    const matches: PeopleRow[] = (allowRestore
      ? await repos.person.searchEmailIncludingRemoved(churchId, email)
      : await repos.person.searchEmail(churchId, email)).filter((p) => normalized && (p.email || "").trim().toLowerCase() === normalized);
    const linked = new Set<string>();
    if (userId && matches.length) {
      for (const link of await repos.userChurch.loadLinks(churchId, matches.map((p) => p.id))) if (link.userId !== userId) linked.add(link.personId);
    }
    const match = PersonEmailMatcher.pick(matches, firstName, lastName, linked);
    const data: PeopleRow[] = match ? [match] : [];
    if (data.length === 0) {
      const household: Household = { churchId, name: lastName };
      await repos.household.save(household);
      let newPerson: Person = {
        churchId,
        householdId: household.id,
        householdRole: "Head",
        name: { first: firstName, last: lastName },
        membershipStatus: "Guest",
        contactInfo: { email }
      };
      newPerson = await repos.person.save(newPerson);
      await WebhookDispatcher.emit(churchId, "person.created", newPerson);
      data.push(await repos.person.load(newPerson.churchId, newPerson.id));
    }
    const result = repos.person.convertAllToModelWithPermissions(churchId, data, canEdit);
    const person = result[0];
    if (allowRestore && person.removed) {
      person.removed = false;
      // Staff removed them, so signing in again must not hand back their old place in a household.
      const household = await repos.household.save({ churchId, name: person.name?.last || lastName });
      person.householdId = household.id;
      person.householdRole = "Head";
      await repos.person.updateHousehold({ id: person.id, churchId, householdId: household.id, householdRole: "Head" });
      await repos.person.restore(churchId, person.id);
    }
    return person;
  }

  // Stores a PNG data URL as the person's profile photo and records when it changed.
  public static async savePhoto(churchId: string, person: Person, dataUrl: string) {
    const key = "/" + churchId + "/membership/people/" + person.id + ".png";
    await FileStorageHelper.store(key, "image/png", Buffer.from(dataUrl.split(",")[1] || "", "base64"));
    person.photoUpdated = new Date();
    person.photo = key + "?dt=" + person.photoUpdated.getTime().toString();
    await (await this.repos()).person.save(person);
  }

  // An approved directory update hands back the pending file's URL; move that file onto the person.
  // Only this church's pending folder is honoured, so a request cannot point at someone else's image.
  public static async applyPendingPhoto(churchId: string, person: Person): Promise<boolean> {
    const photo = person?.photo;
    if (typeof photo !== "string" || !person.id) return false;
    const prefix = "/" + churchId + "/membership/people/pending/";
    const start = photo.indexOf(prefix);
    if (start === -1) return false;
    const name = photo.slice(start + prefix.length).split("?")[0];
    if (!/^[A-Za-z0-9_-]+\.png$/.test(name)) return false;
    await FileStorageHelper.move(prefix + name, "/" + churchId + "/membership/people/" + person.id + ".png");
    person.photoUpdated = new Date();
    person.photo = undefined;
    await (await this.repos()).person.save(person);
    return true;
  }

  private static readonly GUEST_REUSABLE_HOUSEHOLD_BASES = ["Visitor", "Guest"];

  public static async registerGuestHousehold(churchId: string, registration: GuestRegistration, groupId?: string, recordAttendance?: boolean) {
    const members = registration?.members;
    if (!members || members.length === 0) throw new Error("At least one member is required");
    const repos = await this.repos();

    // Someone signing up again reuses their profile: the same first name plus the same email or phone.
    // Reused people are never edited, so an anonymous form cannot overwrite stored details.
    const rawMatches: Person[] = [];
    for (const m of members) {
      const row = (m.email || m.phone) ? await repos.person.findGuestMatch(churchId, { firstName: m.firstName, email: m.email, phone: m.phone }) : null;
      rawMatches.push(row ? repos.person.convertToModel(churchId, row) : null);
    }
    const needsCustomStatuses = rawMatches.some((p) => p?.membershipStatus && !MembershipStatusHelper.isBuiltIn(p.membershipStatus));
    const statusConfig = needsCustomStatuses && repos.setting ? await MembershipStatusHelper.load(churchId, repos) : MembershipStatusHelper.empty();
    // Never reuse a Deceased record on an anonymous QR sign-up.
    const matches = rawMatches.map((p) => {
      if (!p) return null;
      return MembershipStatusHelper.resolve(p.membershipStatus, statusConfig) === "Deceased" ? null : p;
    });
    const primaryMatch = matches.find((p) => p);
    const matchedHouseholdId = primaryMatch?.householdId;
    const primaryBase = primaryMatch ? MembershipStatusHelper.resolve(primaryMatch.membershipStatus, statusConfig) : undefined;
    // Open QR sign-ups may attach new unmatched family members only to a Visitor or Guest household,
    // never to an established Member, Regular Attendee, Staff, or Inactive household.
    const canAttachNewToMatchedHousehold = !!matchedHouseholdId && this.GUEST_REUSABLE_HOUSEHOLD_BASES.includes(primaryBase);
    let newMemberHouseholdId: string = canAttachNewToMatchedHousehold ? matchedHouseholdId : undefined;
    let householdPeople: Person[] = null;

    const people: Person[] = [];
    const submitted: GuestMember[] = [];
    const reusedIds = new Set<string>();
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      let existing = matches[i];
      // A child without contact details is matched by first name inside the household found above.
      if (!existing && !m.email && !m.phone && matchedHouseholdId) {
        if (!householdPeople) {
          householdPeople = repos.person
            .convertAllToModel(churchId, await repos.person.loadByHousehold(churchId, matchedHouseholdId))
            .filter((p) => MembershipStatusHelper.resolve(p.membershipStatus, statusConfig) !== "Deceased");
        }
        const first = (m.firstName || "").trim().toLowerCase();
        const sameName = householdPeople.filter((p) => (p.name?.first || "").trim().toLowerCase() === first);
        if (sameName.length === 1) existing = sameName[0];
      }
      if (existing) {
        if (!reusedIds.has(existing.id)) { reusedIds.add(existing.id); people.push(existing); submitted.push(m); }
        continue;
      }

      const joiningExisting = !!newMemberHouseholdId;
      if (!newMemberHouseholdId) {
        const household: Household = { churchId, name: m.lastName };
        await repos.household.save(household);
        newMemberHouseholdId = household.id;
      }
      // This form is open to anyone, so it can't add a parent to a family that already exists.
      const role = newMemberHouseholdId === matchedHouseholdId && m.householdRole === "Spouse" ? "Other" : m.householdRole;
      const person: Person = {
        churchId,
        householdId: newMemberHouseholdId,
        householdRole: !joiningExisting ? "Head" : (i > 0 && role) || "Other",
        name: { first: m.firstName, last: m.lastName },
        membershipStatus: "Visitor",
        contactInfo: { ...(registration.address || {}) }
      };
      if (m.title) person.name.prefix = m.title;
      if (m.email) person.contactInfo.email = m.email;
      if (m.phone) person.contactInfo.mobilePhone = m.phone;
      // birthDate is a validated YYYY-MM-DD string; PersonRepo stores it as a date-only value.
      // Person.birthDate is typed Date, so the string is assigned without converting it.
      if (m.birthDate) Object.assign(person, { birthDate: m.birthDate });
      if (m.gender) person.gender = m.gender;
      if (m.grade) person.grade = m.grade;
      if (i === 0 && registration.maritalStatus) person.maritalStatus = registration.maritalStatus;
      const saved = await repos.person.save(person);
      if (m.photo) await this.savePhoto(churchId, saved, m.photo);
      await WebhookDispatcher.emit(churchId, "person.created", saved);
      people.push(saved);
      submitted.push(m);
    }

    // The sign-up itself has succeeded by now, so a failed group add or note is logged, not returned.
    if (groupId) {
      try {
        const group = await repos.group.load(churchId, groupId);
        if (group) {
          const memberIds = new Set((await repos.groupMember.loadForGroup(churchId, groupId)).map((gm) => gm.personId));
          for (const p of people) {
            if (memberIds.has(p.id)) continue;
            const gm = await repos.groupMember.save({ churchId, groupId, personId: p.id, joinDate: new Date() });
            await repos.groupMemberHistory.log(churchId, groupId, p.id, "joined");
            await WebhookDispatcher.emit(churchId, "group.member.added", gm);
          }
        }
      } catch (err) {
        console.error("[PersonHelper] guest group add failed:", err);
      }
      // Only the group's scheduled service times that are under way right now count; otherwise nothing is recorded.
      if (recordAttendance) {
        const at = new Date();
        for (const p of people) {
          try {
            await getAttendanceModuleGateway().recordAttendance(churchId, p.id, groupId, at);
          } catch (err) {
            console.error("[PersonHelper] guest attendance failed:", err);
          }
        }
      }
    }
    if (registration.comments) {
      const head = people[0];
      try {
        // The Notes tab reads the person's own conversation, so the new one is linked back.
        const conversationId = await getMessagingModuleGateway().createPersonNote(churchId, head.id, `${head.name?.first} ${head.name?.last} Notes`, registration.comments);
        if (!reusedIds.has(head.id)) {
          head.conversationId = conversationId;
          await repos.person.save(head);
        } else if (!head.conversationId) {
          // Only link the reused person's Notes tab when it has none, and touch nothing else on their record.
          await repos.person.updateFieldsByIds(churchId, [head.id], { conversationId });
        }
      } catch (err) {
        console.error("[PersonHelper] guest comment note failed:", err);
      }
    }

    // Echo the submitted names, never the stored ones, so the public form reveals nothing about a matched person.
    const resultHouseholdId = newMemberHouseholdId || matchedHouseholdId;
    return { householdId: resultHouseholdId, people: people.map((p, i) => ({ id: p.id, name: { first: submitted[i].firstName, last: submitted[i].lastName } })) };
  }

  public static async claim(au: AuthenticatedUser, churchId: string) {
    if (reservedPilot(churchId) !== inPilot()) throw Error("Internal pilot membership only");
    if (au?.email) {
      const repos = await this.repos();
      const canEdit = au.checkAccess(Permissions.people.edit);
      let existing: UserChurch = await repos.userChurch.loadByUserId(au.id, churchId);
      // A login that already opens a live person stays with them. Only staff can move it, never a new email address.
      const linkedId = existing?.personId || (au.churchId === churchId ? au.personId : "");
      const row = linkedId ? await repos.person.load(churchId, linkedId) : null;
      const person: Person = row
        ? repos.person.convertToModelWithPermissions(churchId, row, canEdit)
        : await this.getPerson(churchId, au.email, au.firstName, au.lastName, canEdit, true, au.id);

      const userChurch: UserChurch = {
        userId: au.id,
        churchId,
        personId: person.id
      };

      if (!existing) {
        existing = await repos.userChurch.save(userChurch);
      } else {
        if (existing.personId !== person.id) {
          existing.personId = person.id;
          await repos.userChurch.save(existing);
        }
      }
      // Apply any SSO photo stashed before this person existed (never overwrites an existing photo).
      await SsoHelper.applyStashedPhoto(au.id, churchId, person, repos);
      return { person, userChurch: existing || userChurch };
    }
  }
}
