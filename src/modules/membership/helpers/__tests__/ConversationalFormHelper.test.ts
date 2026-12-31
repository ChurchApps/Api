import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { ConversationalFormHelper } from "../ConversationalFormHelper.js";
import type { Household, Person, Question } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";

const q = (id: string, fieldType: string, title: string) => ({ id, fieldType, title });
const a = (questionId: string, value: string) => ({ questionId, value });

describe("ConversationalFormHelper.extractContact", () => {
  it("maps by fieldType (Email/Phone Number) and first/last name titles", () => {
    const questions = [
      q("q1", "Email", "Email Address"),
      q("q2", "Phone Number", "Cell"),
      q("q3", "Textbox", "First Name"),
      q("q4", "Textbox", "Last Name")
    ];
    const answers = [a("q1", "  jane@doe.com "), a("q2", "555-1234"), a("q3", "Jane"), a("q4", "Doe")];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), {
      email: "jane@doe.com",
      phone: "555-1234",
      firstName: "Jane",
      lastName: "Doe"
    });
  });

  it("maps by title keyword when fieldType is generic", () => {
    const questions = [q("q1", "Textbox", "Your Email"), q("q2", "Textbox", "Mobile phone")];
    const answers = [a("q1", "x@y.com"), a("q2", "111")];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), { email: "x@y.com", phone: "111" });
  });

  it("splits a single full-name field into first/last", () => {
    const questions = [q("q1", "Textbox", "Name")];
    const answers = [a("q1", "Ada Lovelace King")];
    const c = ConversationalFormHelper.extractContact(questions, answers);
    assert.equal(c.firstName, "Ada");
    assert.equal(c.lastName, "Lovelace King");
  });

  it("ignores blank answers and unmatched questions", () => {
    const questions = [q("q1", "Email", "Email"), q("q2", "Heading", "Welcome"), q("q3", "Textbox", "Favorite Color")];
    const answers = [a("q1", "   "), a("q3", "Blue")];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), {});
  });
});

describe("ConversationalFormHelper.extractContact address", () => {
  it("reads the address parts of a connect card", () => {
    const questions = [
      q("q1", "Textbox", "First Name"),
      q("q2", "Textbox", "Last Name"),
      q("q3", "Email", "Email"),
      q("q4", "Phone Number", "Phone Number"),
      q("q5", "Textbox", "Address"),
      q("q6", "Textbox", "City"),
      q("q7", "Textbox", "State"),
      q("q8", "Textbox", "Zip")
    ];
    const answers = [
      a("q1", "Jane"), a("q2", "Doe"), a("q3", "jane@doe.com"), a("q4", "555-1234"), a("q5", "12 Main St"), a("q6", "Tulsa"), a("q7", "OK"), a("q8", "74101")
    ];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), {
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@doe.com",
      phone: "555-1234",
      address1: "12 Main St",
      city: "Tulsa",
      state: "OK",
      zip: "74101"
    });
  });

  it("reads the apartment and ignores a trailing colon or asterisk in the title", () => {
    const questions = [q("q1", "Textbox", "Address:"), q("q2", "Textbox", "Apartment or Suite"), q("q3", "Textbox", "Zip Code *")];
    const answers = [a("q1", "12 Main St"), a("q2", "Apt 4"), a("q3", "74101")];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), { address1: "12 Main St", address2: "Apt 4", zip: "74101" });
  });

  it("never reads an email question as the street address", () => {
    const questions = [q("q1", "Textbox", "Email Address"), q("q2", "Textbox", "Confirm Email Address")];
    const answers = [a("q1", "jane@doe.com"), a("q2", "jane@doe.com")];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), { email: "jane@doe.com" });
  });

  it("matches whole titles only and skips types that cannot hold an address", () => {
    const questions = [q("q1", "Textbox", "State your prayer request"), q("q2", "Checkbox", "State"), q("q3", "Textbox", "City")];
    const answers = [a("q1", "Healing"), a("q2", "OK,TX"), a("q3", "Tulsa")];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), { city: "Tulsa" });
  });

  it("keeps the first answered address", () => {
    const questions = [q("q1", "Textbox", "Address"), q("q2", "Textbox", "Address"), q("q3", "Textbox", "Address")];
    const answers = [a("q1", " "), a("q2", "12 Main St"), a("q3", "99 Other Rd")];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), { address1: "12 Main St" });
  });

  it("puts a multi-line address on one line and cuts values to the column size", () => {
    const questions = [q("q1", "Text Area", "Address"), q("q2", "Textbox", "Address Line 2"), q("q3", "Textbox", "State")];
    const answers = [a("q1", "12 Main St\r\nRear house"), a("q2", "x".repeat(80)), a("q3", "North Carolina")];
    assert.deepEqual(ConversationalFormHelper.extractContact(questions, answers), { address1: "12 Main St Rear house", address2: "x".repeat(50), state: "North Caro" });
  });
});

describe("ConversationalFormHelper.applyTokens", () => {
  it("replaces all occurrences of {firstName} and {churchName}", () => {
    const out = ConversationalFormHelper.applyTokens("Hi {firstName}, welcome to {churchName}! Thanks {firstName}.", {
      firstName: "Sam",
      churchName: "Grace Church"
    });
    assert.equal(out, "Hi Sam, welcome to Grace Church! Thanks Sam.");
  });

  it("is blank-safe for missing token values", () => {
    assert.equal(ConversationalFormHelper.applyTokens("Hi {firstName}!", {}), "Hi !");
  });

  it("returns falsy templates unchanged", () => {
    assert.equal(ConversationalFormHelper.applyTokens("", { firstName: "X" }), "");
    assert.equal(ConversationalFormHelper.applyTokens(null as string, {}), null);
  });
});

describe("ConversationalFormHelper.answersTable", () => {
  it("lists each answered question with readable, escaped values", () => {
    const questions: Question[] = [
      q("h1", "Heading", "About you"),
      q("q1", "Textbox", "Name"),
      q("q2", "Yes/No", "First visit?"),
      Object.assign({} as Question, { id: "q3", fieldType: "Multiple Choice", title: "Service", choices: [{ text: "9:00 AM", value: "early" }, { text: "11:00 AM", value: "late" }] }),
      Object.assign({} as Question, { id: "q4", fieldType: "Checkbox", title: "Interests", choices: [{ text: "Kids", value: "k" }, { text: "Music", value: "m" }] }),
      q("q5", "Textbox", "Notes")
    ];
    const answers = [a("q1", "<b>Sam</b>"), a("q2", "True"), a("q3", "late"), a("q4", "k,m"), a("q5", "  ")];
    const html = ConversationalFormHelper.answersTable(questions, answers);
    assert.ok(html.includes("&lt;b&gt;Sam&lt;/b&gt;"));
    assert.ok(html.includes(">Yes<"));
    assert.ok(html.includes(">11:00 AM<"));
    assert.ok(html.includes(">Kids, Music<"));
    assert.ok(!html.includes("About you"));
    assert.ok(!html.includes("Notes"));
  });

  it("is empty when nothing was answered", () => {
    assert.equal(ConversationalFormHelper.answersTable([q("q1", "Textbox", "Name")], []), "");
  });

  it("fills {answers} in a template", () => {
    assert.equal(ConversationalFormHelper.applyTokens("Thanks!{answers}", { answers: "<table></table>" }), "Thanks!<table></table>");
    assert.equal(ConversationalFormHelper.applyTokens("Your {answers}", {}), "Your ");
  });
});

describe("ConversationalFormHelper.findOrCreatePerson", () => {
  const makeRepos = (searchResult: { id: string; email: string }[]) => {
    const person = {
      save: mock.fn(async (p: Person) => ({ ...p, id: "newPid" })),
      load: mock.fn(async (_c: string, id: string) => ({ id, email: "created@x.com" })),
      searchEmail: mock.fn(async () => searchResult),
      convertToModel: mock.fn((_c: string, row: Person) => row)
    };
    const household = { save: mock.fn(async (h: Household) => Object.assign(h, { id: "hh1" })) };
    return Object.assign({} as Repos, { person, household });
  };

  it("returns null without an email", async () => {
    const repos = makeRepos([]);
    assert.equal(await ConversationalFormHelper.findOrCreatePerson(repos, "ch1", { firstName: "A" }), null);
    assert.equal(repos.person.searchEmail.mock.callCount(), 0);
  });

  it("reuses an existing person on exact email match and never creates", async () => {
    const repos = makeRepos([{ id: "existing", email: "Match@Example.com" }]);
    const result = await ConversationalFormHelper.findOrCreatePerson(repos, "ch1", { email: "match@example.com" });
    assert.equal(result.id, "existing");
    assert.equal(repos.person.save.mock.callCount(), 0);
    assert.equal(repos.household.save.mock.callCount(), 0);
  });

  it("ignores partial (LIKE) matches that are not the exact email", async () => {
    const repos = makeRepos([{ id: "other", email: "notmatch@example.com.uk" }]);
    const result = await ConversationalFormHelper.findOrCreatePerson(repos, "ch1", { email: "match@example.com", firstName: "New", lastName: "Guest" });
    assert.ok(repos.household.save.mock.callCount() > 0);
    assert.ok(repos.person.save.mock.callCount() > 0);
    assert.equal(result.id, "newPid");
  });

  it("creates a Guest household+person with contact fields when none exists", async () => {
    const repos = makeRepos([]);
    await ConversationalFormHelper.findOrCreatePerson(repos, "ch1", { email: "new@x.com", firstName: "Pat", lastName: "Lee", phone: "555" });
    const saved = repos.person.save.mock.calls[0].arguments[0];
    assert.equal(saved.membershipStatus, "Guest");
    assert.equal(saved.householdRole, "Head");
    assert.equal(saved.householdId, "hh1");
    assert.deepEqual(saved.name, { first: "Pat", last: "Lee" });
    assert.deepEqual(saved.contactInfo, { email: "new@x.com", mobilePhone: "555" });
  });

  it("saves the address on a new person", async () => {
    const repos = makeRepos([]);
    await ConversationalFormHelper.findOrCreatePerson(repos, "ch1", { email: "new@x.com", phone: "555", address1: "12 Main St", city: "Tulsa", state: "OK", zip: "74101" });
    assert.deepEqual(repos.person.save.mock.calls[0].arguments[0].contactInfo, {
      email: "new@x.com",
      mobilePhone: "555",
      address1: "12 Main St",
      city: "Tulsa",
      state: "OK",
      zip: "74101"
    });
  });

  it("does not change an existing person when the form has an address", async () => {
    const repos = makeRepos([{ id: "existing", email: "match@example.com" }]);
    const result = await ConversationalFormHelper.findOrCreatePerson(repos, "ch1", { email: "match@example.com", phone: "555", address1: "12 Main St", zip: "74101" });
    assert.deepEqual(result, { id: "existing", email: "match@example.com" });
    assert.equal(repos.person.save.mock.callCount(), 0);
  });
});
