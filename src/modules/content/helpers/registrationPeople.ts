// How many places a sign-up takes. Everyone listed counts. A registrant with no attendee row counts too: older sign-ups
// saved them without one. An attendee row with no person link may be the registrant (guests), so then they are not added again.
// RegistrationRepo's peopleSql applies the same rule to stored sign-ups.
export const registrationPeople = (registrantId: string | null | undefined, members: { personId?: string | null }[]): number => {
  const listed = members.some((m) => !m.personId || m.personId === registrantId);
  return members.length + (members.length === 0 || (registrantId && !listed) ? 1 : 0);
};
