import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'

/** The institution day for a timestamp with time zone. */
export function rosterDateIST(at: SQLWrapper): SQL {
  return sql`(${at} at time zone 'Asia/Kolkata')::date`
}

/** A finalised section keeps its members for reads dated before its promotion. */
export function sectionRosterOn(sectionId: SQLWrapper, onDate: SQLWrapper): SQL {
  return sql`not exists (select 1 from academic_sections promoted_section
    where promoted_section.id = ${sectionId}
      and ${rosterDateIST(sql`promoted_section.school_promoted_at`)} <= (${onDate})::date)`
}
