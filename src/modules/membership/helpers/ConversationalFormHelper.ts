import type { Repos } from "../repositories/index.js";
import type { Answer, Household, Person, Question } from "../models/index.js";
import { WebhookDispatcher } from "../../../shared/webhooks/WebhookDispatcher.js";

export interface FormContact {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  zip?: string;
}

type AddressField = "address1" | "address2" | "city" | "state" | "zip";

// Whole titles, never fragments: "Email Address" is not a street and "State your prayer request" is not a state.
const ADDRESS_TITLES: Record<AddressField, string[]> = {
  address1: ["address", "street", "street address", "home address", "mailing address", "address line 1", "address 1"],
  address2: [
    "address line 2", "address 2", "apartment", "apt", "suite", "unit", "apartment or suite", "apt/suite"
  ],
  city: ["city", "town", "city/town"],
  state: ["state", "province", "state/province", "state or province"],
  zip: ["zip", "zip code", "postal code", "zip/postal code", "postcode"]
};
// The people column sizes, as in GuestRegistrationHelper.
const ADDRESS_LENGTHS: Record<AddressField, number> = { address1: 50, address2: 50, city: 30, state: 10, zip: 10 };
const ADDRESS_FIELDS = Object.keys(ADDRESS_TITLES) as AddressField[];
const NOT_ADDRESS_TYPES = [
  "Heading", "Payment", "File Upload", "Checkbox", "Yes/No", "Date", "Email", "Phone Number"
];

const addressFieldFor = (q: Question): AddressField | undefined => {
  if (NOT_ADDRESS_TYPES.includes(q.fieldType)) return undefined;
  const title = (q.title || "").toLowerCase().trim().replace(/[\s:*]+$/, "");
  return ADDRESS_FIELDS.find((f) => ADDRESS_TITLES[f].includes(title));
};

const escapeHtml = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
};

export class ConversationalFormHelper {
  static extractContact(questions: Question[], answers: Answer[]): FormContact {
    const contact: FormContact = {};
    const valueFor = (q: Question) => (answers || []).find((a) => a.questionId === q.id)?.value?.trim();
    (questions || []).forEach((q) => {
      const v = valueFor(q);
      if (!v) return;
      const title = (q.title || "").toLowerCase().trim();
      const ft = q.fieldType;
      if (!contact.email && (ft === "Email" || title.includes("email"))) contact.email = v;
      else if (!contact.phone && (ft === "Phone Number" || title.includes("phone") || title.includes("mobile") || title.includes("cell"))) contact.phone = v;
      else if (!contact.firstName && title.includes("first name")) contact.firstName = v;
      else if (!contact.lastName && title.includes("last name")) contact.lastName = v;
      else if (!contact.firstName && !contact.lastName && (title === "name" || title.includes("full name") || title.includes("your name"))) {
        const parts = v.split(/\s+/);
        contact.firstName = parts.shift();
        contact.lastName = parts.join(" ") || undefined;
      } else {
        const field = addressFieldFor(q);
        if (field && !contact[field]) contact[field] = v.replace(/\s+/g, " ").slice(0, ADDRESS_LENGTHS[field]);
      }
    });
    return contact;
  }

  static applyTokens(template: string, tokens: { firstName?: string; churchName?: string; answers?: string }): string {
    if (!template) return template;
    return template.replace(/\{firstName\}/g, tokens.firstName || "").replace(/\{churchName\}/g, tokens.churchName || "").replace(/\{answers\}/g, tokens.answers || "");
  }

  static answersTable(questions: Question[], answers: Answer[]): string {
    const rows: string[] = [];
    (questions || []).forEach((q) => {
      if (q.fieldType === "Heading") return;
      const value = (answers || []).find((a) => a.questionId === q.id)?.value?.trim();
      if (!value) return;
      rows.push("<tr><th style=\"font-size: 16px\" width=\"30%\">" + escapeHtml(q.title) + "</th><td style=\"font-size: 15px\">" + escapeHtml(this.displayValue(q, value)) + "</td></tr>");
    });
    if (rows.length === 0) return "";
    return "<table role=\"presentation\" style=\"text-align: left;\" cellspacing=\"8\" width=\"80%\"><tbody>" + rows.join("") + "</tbody></table>";
  }

  private static displayValue(q: Question, value: string): string {
    if (q.fieldType === "Yes/No") return value === "True" ? "Yes" : value === "False" ? "No" : value;
    const choices: { text?: string; value?: string }[] = Array.isArray(q.choices) ? q.choices : [];
    if (q.fieldType === "Multiple Choice") return choices.find((c) => c.value === value)?.text || value;
    if (q.fieldType === "Checkbox") return value.split(",").map((v) => choices.find((c) => c.value === v)?.text || v).join(", ");
    return value;
  }

  static async findOrCreatePerson(repos: Repos, churchId: string, contact: FormContact): Promise<Person | null> {
    if (!contact?.email) return null;
    const email = contact.email.trim();

    const matches = (await repos.person.searchEmail(churchId, email)) || [];
    const existing = matches.find((p) => (p.email || "").toLowerCase() === email.toLowerCase());
    if (existing) return repos.person.convertToModel(churchId, existing);

    const household: Household = { churchId, name: contact.lastName || contact.firstName || email };
    await repos.household.save(household);

    let person: Person = {
      churchId,
      householdId: household.id,
      householdRole: "Head",
      name: { first: contact.firstName, last: contact.lastName },
      membershipStatus: "Guest",
      contactInfo: { email }
    };
    if (contact.phone) person.contactInfo.mobilePhone = contact.phone;
    ADDRESS_FIELDS.forEach((f) => { if (contact[f]) person.contactInfo[f] = contact[f]; });
    person = await repos.person.save(person);
    await WebhookDispatcher.emit(churchId, "person.created", person);
    return repos.person.convertToModel(churchId, await repos.person.load(person.churchId, person.id));
  }
}
