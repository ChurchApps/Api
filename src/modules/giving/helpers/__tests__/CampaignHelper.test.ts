import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CampaignHelper, type GivingTotal } from "../CampaignHelper.js";
import type { Campaign, Pledge } from "../../models/index.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const campaign: Campaign = { id: "CAM00000001", churchId: "CHU00000001", fundId: "FUN00000001", name: "Building Fund Campaign", goalAmount: 50000, startDate: "2026-01-01" };

describe("CampaignHelper", () => {
  describe("getStatus", () => {
    it("returns notStarted when pledged but nothing given", () => {
      assert.equal(CampaignHelper.getStatus(500, 0), "notStarted");
    });

    it("returns inProgress when given is below the pledge", () => {
      assert.equal(CampaignHelper.getStatus(500, 100), "inProgress");
    });

    it("returns fulfilled when given equals the pledge", () => {
      assert.equal(CampaignHelper.getStatus(500, 500), "fulfilled");
    });

    it("returns beyondPledged when given exceeds the pledge", () => {
      assert.equal(CampaignHelper.getStatus(500, 500.01), "beyondPledged");
    });

    it("returns nonPledged when there is no pledge", () => {
      assert.equal(CampaignHelper.getStatus(0, 250), "nonPledged");
    });

    it("treats sub-cent floating point differences as equal", () => {
      assert.equal(CampaignHelper.getStatus(100, 99.999999999), "fulfilled");
      assert.equal(CampaignHelper.getStatus(0.1 + 0.2, 0.3), "fulfilled");
    });
  });

  describe("buildRows", () => {
    it("merges pledges and giving by person and computes status", () => {
      const pledges: Pledge[] = [
        { id: "PLE00000001", campaignId: campaign.id, personId: "PER00000001", amount: 1000 },
        { id: "PLE00000002", campaignId: campaign.id, personId: "PER00000002", amount: 500 },
        { id: "PLE00000003", campaignId: campaign.id, personId: "PER00000003", amount: 200 }
      ];
      const giving: GivingTotal[] = [
        { campaignId: campaign.id, personId: "PER00000001", amount: 250 },
        { campaignId: campaign.id, personId: "PER00000002", amount: 500 },
        { campaignId: campaign.id, personId: "PER00000004", amount: 75 }
      ];

      const rows = CampaignHelper.buildRows(campaign, pledges, giving);
      const byPerson = Object.fromEntries(rows.map((r) => [r.personId, r]));

      assert.equal(rows.length, 4);
      assertObjectContains(byPerson["PER00000001"], { pledgedAmount: 1000, givenAmount: 250, status: "inProgress", pledgeId: "PLE00000001" });
      assertObjectContains(byPerson["PER00000002"], { pledgedAmount: 500, givenAmount: 500, status: "fulfilled" });
      assertObjectContains(byPerson["PER00000003"], { pledgedAmount: 200, givenAmount: 0, status: "notStarted" });
      assertObjectContains(byPerson["PER00000004"], { pledgedAmount: 0, givenAmount: 75, status: "nonPledged" });
    });

    it("sums multiple pledges from the same person", () => {
      const pledges: Pledge[] = [
        { id: "PLE00000001", campaignId: campaign.id, personId: "PER00000001", amount: 100 },
        { id: "PLE00000002", campaignId: campaign.id, personId: "PER00000001", amount: 150 }
      ];
      const rows = CampaignHelper.buildRows(campaign, pledges, [{ campaignId: campaign.id, personId: "PER00000001", amount: 300 }]);

      assert.equal(rows.length, 1);
      assertObjectContains(rows[0], { pledgedAmount: 250, givenAmount: 300, status: "beyondPledged" });
    });

    it("keeps anonymous giving as a personId-null row", () => {
      const rows = CampaignHelper.buildRows(campaign, [], [{ campaignId: campaign.id, personId: null, amount: 40 }]);
      assert.equal(rows.length, 1);
      assertObjectContains(rows[0], { personId: null, givenAmount: 40, status: "nonPledged" });
    });

    it("tags every row with the campaign id", () => {
      const rows = CampaignHelper.buildRows(campaign, [{ id: "PLE00000001", campaignId: campaign.id, personId: "PER00000001", amount: 10 }], []);
      assert.equal(rows[0].campaignId, campaign.id);
    });
  });

  describe("buildProgress", () => {
    const pledges: Pledge[] = [
      { id: "PLE00000001", campaignId: campaign.id, personId: "PER00000001", amount: 1000 },
      { id: "PLE00000002", campaignId: campaign.id, personId: "PER00000002", amount: 500 }
    ];
    const giving: GivingTotal[] = [
      { campaignId: campaign.id, personId: "PER00000001", amount: 250 },
      { campaignId: campaign.id, personId: "PER00000003", amount: 100 },
      { campaignId: campaign.id, personId: null, amount: 50 }
    ];

    it("computes totals across pledged and non-pledged donors", () => {
      const result = CampaignHelper.buildProgress(campaign, pledges, giving, false);
      assert.equal(result.totalPledged, 1500);
      assert.equal(result.totalGiven, 400);
      assert.equal(result.pledgeCount, 2);
      assert.equal(result.donorCount, 3);
      assert.equal(result.campaign, campaign);
      assert.equal(result.rows, undefined);
    });

    it("includes per-person rows when requested", () => {
      const result = CampaignHelper.buildProgress(campaign, pledges, giving, true);
      assert.equal(result.rows.length, 4);
    });

    it("handles a campaign with no pledges and no giving", () => {
      const result = CampaignHelper.buildProgress(campaign, [], [], true);
      assertObjectContains(result, { totalPledged: 0, totalGiven: 0, pledgeCount: 0, donorCount: 0, rows: [] });
    });
  });

  describe("buildPeopleRows", () => {
    it("splits pledges and giving per campaign and tags campaign names", () => {
      const second: Campaign = { id: "CAM00000002", churchId: campaign.churchId, fundId: "FUN00000002", name: "Missions Trip" };
      const pledges: Pledge[] = [
        { id: "PLE00000001", campaignId: campaign.id, personId: "PER00000001", amount: 1000 },
        { id: "PLE00000002", campaignId: second.id, personId: "PER00000001", amount: 300 }
      ];
      const giving: GivingTotal[] = [
        { campaignId: campaign.id, personId: "PER00000001", amount: 1000 },
        { campaignId: second.id, personId: "PER00000002", amount: 50 }
      ];

      const rows = CampaignHelper.buildPeopleRows([campaign, second], pledges, giving);

      assert.equal(rows.length, 3);
      const first = rows.find((r) => r.campaignId === campaign.id && r.personId === "PER00000001");
      assertObjectContains(first, { campaignName: "Building Fund Campaign", pledgedAmount: 1000, givenAmount: 1000, status: "fulfilled" });
      const secondPledge = rows.find((r) => r.campaignId === second.id && r.personId === "PER00000001");
      assertObjectContains(secondPledge, { campaignName: "Missions Trip", pledgedAmount: 300, givenAmount: 0, status: "notStarted" });
      const nonPledged = rows.find((r) => r.campaignId === second.id && r.personId === "PER00000002");
      assertObjectContains(nonPledged, { pledgedAmount: 0, givenAmount: 50, status: "nonPledged" });
    });
  });
});
