export interface MergeFieldPerson {
  firstName?: string;
  lastName?: string;
  displayName?: string;
  email?: string;
  donorNumber?: string;
}

export interface MergeFieldChurch {
  name?: string;
}

export interface MergeFieldDef {
  key: string;
  label: string;
}

export class MergeFieldHelper {

  static availableFields: MergeFieldDef[] = [
    { key: "{{firstName}}", label: "First Name" },
    { key: "{{lastName}}", label: "Last Name" },
    { key: "{{displayName}}", label: "Display Name" },
    { key: "{{email}}", label: "Email" },
    { key: "{{donorNumber}}", label: "Donor Number" },
    { key: "{{churchName}}", label: "Church Name" },
    { key: "{{amount}}", label: "Amount" },
    { key: "{{giftDate}}", label: "Gift Date" },
    { key: "{{fund}}", label: "Fund" },
    { key: "{{receipt}}", label: "Receipt" }
  ];

  // Filled only for workflows started by a donation; blanked otherwise so placeholders never leak.
  private static giftKeys = ["amount", "giftDate", "fund", "receipt"];

  // html: the template is an HTML body, so values people and staff typed are escaped. {{receipt}} is HTML the server built.
  static resolve(template: string, person: MergeFieldPerson, church?: MergeFieldChurch, extras?: Record<string, string>, options?: { html?: boolean }): string {
    const v = options?.html ? (value: string) => this.escapeHtml(value) : (value: string) => value;
    let result = template
      .replace(/\{\{firstName\}\}/g, () => v(person.firstName || ""))
      .replace(/\{\{lastName\}\}/g, () => v(person.lastName || ""))
      .replace(/\{\{displayName\}\}/g, () => v(person.displayName || ""))
      .replace(/\{\{email\}\}/g, () => v(person.email || ""))
      .replace(/\{\{donorNumber\}\}/g, () => v(person.donorNumber || ""))
      .replace(/\{\{churchName\}\}/g, () => v(church?.name || ""));
    this.giftKeys.forEach((key) => {
      const value = extras?.[key] ?? "";
      result = result.split("{{" + key + "}}").join(key === "receipt" ? value : v(value));
    });
    return result;
  }

  private static escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  static resolveSample(template: string, churchName?: string): string {
    return this.resolve(template, {
      firstName: "John",
      lastName: "Smith",
      displayName: "John Smith",
      email: "john@example.com",
      donorNumber: "1042"
    }, { name: churchName || "Your Church" }, {
      amount: "$50.00",
      giftDate: new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
      fund: "General Fund",
      receipt: "<table role=\"presentation\" cellspacing=\"8\"><tr><th>Fund</th><th>Amount</th></tr><tr><td>General Fund</td><td>$40.00</td></tr><tr><td>Missions</td><td>$10.00</td></tr><tr><th>Total</th><td>$50.00</td></tr></table>"
    });
  }

}
