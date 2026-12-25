import { sql, type RawBuilder } from "kysely";

export function typeUsage(churchId: string, typeId: string | RawBuilder<string>) {
  return sql<number>`(SELECT COUNT(*) FROM registrationMembers m
    JOIN registrations r ON r.id=m.registrationId AND r.churchId=m.churchId
    WHERE m.churchId=${churchId} AND m.registrationTypeId=${typeId} AND r.status IN ('pending','confirmed'))`;
}

export function selectionUsage(churchId: string, selectionId: string | RawBuilder<string>) {
  return sql<number | string>`(SELECT COALESCE(SUM(c.quantity),0) FROM registrationSelectionChoices c
    JOIN registrations r ON r.id=c.registrationId AND r.churchId=c.churchId
    WHERE c.churchId=${churchId} AND c.selectionId=${selectionId} AND r.status IN ('pending','confirmed'))`;
}
