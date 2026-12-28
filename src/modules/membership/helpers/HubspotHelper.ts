import { Environment } from "./index.js";

interface HubspotObject { id: string; properties?: Record<string, string> }

enum AssociationSpecAssociationCategoryEnum {
  HubspotDefined = "HUBSPOT_DEFINED",
  UserDefined = "USER_DEFINED",
  IntegratorDefined = "INTEGRATOR_DEFINED"
}

// HubSpot association type IDs
const AssociationTypes = { companyToContact: 280 };

export class HubspotHelper {
  private static request = async <T>(method: "POST" | "PUT" | "PATCH", path: string, body: unknown): Promise<T> => {
    const response = await fetch("https://api.hubapi.com" + path, {
      method,
      headers: { Authorization: `Bearer ${Environment.hubspotKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!response.ok) throw new Error(`HubSpot request failed: ${response.status} ${await response.text()}`);
    return await response.json() as T;
  };

  static lookupCompany = async (query: string) => {
    const response = await this.request<{ results: HubspotObject[] }>("POST", "/crm/v3/objects/companies/search", { query, limit: 1, after: "", sorts: [], properties: [], filterGroups: [] });
    return response.results[0];
  };

  static register = async (
    churchId: string,
    companyName: string,
    firstName: string,
    lastName: string,
    address: string,
    city: string,
    state: string,
    zip: string,
    country: string,
    email: string,
    initialApp: string
  ) => {
    if (Environment.hubspotKey) {
      const company: { properties: Record<string, string> } = {
        properties: {
          church_id: churchId,
          name: companyName,
          description: initialApp,
          address,
          city,
          state,
          zip,
          country
        }
      };

      const contact: { properties: Record<string, string> } = {
        properties: {
          firstname: firstName,
          lastname: lastName,
          email,
          company: companyName,
          address,
          city,
          state,
          zip,
          country,
          initial_app: initialApp
        }
      };

      const [companyResponse, contactResponse] = await Promise.all([this.request<HubspotObject>("POST", "/crm/v3/objects/companies", company), this.request<HubspotObject>("POST", "/crm/v3/objects/contacts", contact)]);

      await this.request("PUT", `/crm/v4/objects/companies/${companyResponse.id}/associations/contacts/${contactResponse.id}`, [
        {
          associationCategory: AssociationSpecAssociationCategoryEnum.HubspotDefined,
          associationTypeId: AssociationTypes.companyToContact
        }
      ]);
    }
  };

  static setProperties = async (companyId: string, properties: Record<string, string>) => {
    try {
      return await this.request<HubspotObject>("PATCH", `/crm/v3/objects/companies/${encodeURIComponent(companyId)}`, { properties });
    } catch (error) {
      return { error };
    }
  };
}
