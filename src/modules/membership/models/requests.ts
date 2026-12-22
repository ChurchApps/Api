import type { Person } from "./index.js";

interface RequestBase {
  // Common request properties
}

export interface BulkPersonDeleteRequest extends RequestBase {
  personIds: string[];
}

export interface BulkPersonUpdateRequest extends RequestBase {
  personIds: string[];
  updates: {
    membershipStatus?: string;
    maritalStatus?: string;
    gender?: string;
    optedOut?: boolean;
  };
}

export interface BulkGroupMemberRequest extends RequestBase {
  groupId: string;
  personIds: string[];
}

export interface PersonMergeBody extends RequestBase {
  winnerId?: string;
  loserId?: string;
  // The kept person's fields as resolved in the dialog.
  person?: Partial<Person>;
}
