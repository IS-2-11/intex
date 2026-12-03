// University Project Board data (public /project-board page and the inquiry form's ?project= pre-fill).
// Lists two kinds of entries:
//   - open_problem rows that are open, already posted, and whose apply_by date has not passed in
//     Solomon Islands time (Pacific/Guadalcanal), so a listing doesn't vanish early for local staff
//   - published programs of type "project" that are not completed (planned or ongoing work)
// Each entry gets a key: "<problem_id>" or "program-<program_id>". findBoardProject() validates the key
// with a strict pattern (and the integer range) before querying, and only finds entries the board
// would show, so the inquiry form can't be used to reveal unpublished or closed items.
"use strict";

function openProblems(db) {
  return db("open_problem as o")
    .where("o.status", "open")
    .where("o.posted_at", "<=", db.fn.now())
    .where((query) => {
      query.whereNull("o.apply_by")
        .orWhere("o.apply_by", ">=", db.raw("(CURRENT_TIMESTAMP AT TIME ZONE 'Pacific/Guadalcanal')::date"));
    });
}

function unfinishedPrograms(db) {
  return db("program as pr")
    .where({ "pr.program_type": "project", "pr.is_published": true })
    .where((query) => {
      query.whereNull("pr.program_status").orWhereNot("pr.program_status", "completed");
    });
}

async function listBoardProjects(db) {
  const [problems, programs] = await Promise.all([
    openProblems(db)
      .leftJoin("pillar as p", "p.pillar_id", "o.pillar_id")
      .select("o.problem_id", "o.title", "o.description", "o.status", "o.funding_amount", "p.pillar_name")
      .select(db.raw("to_char(o.apply_by, 'YYYY-MM-DD') as deadline"))
      .orderByRaw("o.apply_by asc nulls last")
      .orderBy("o.posted_at", "desc")
      .orderBy("o.problem_id"),
    unfinishedPrograms(db)
      .join("pillar as p", "p.pillar_id", "pr.pillar_id")
      .select("pr.program_id", "pr.program_name as title", "pr.description", "pr.program_status as status", "p.pillar_name")
      .orderBy("pr.program_name")
      .orderBy("pr.program_id"),
  ]);

  return [
    ...problems.map(({ problem_id, ...project }) => ({ ...project, key: String(problem_id) })),
    ...programs.map(({ program_id, ...project }) => ({
      ...project, key: `program-${program_id}`, deadline: null, funding_amount: null,
    })),
  ];
}

function findBoardProject(db, key) {
  if (typeof key !== "string") return null;
  const match = /^(program-)?([1-9]\d{0,9})$/.exec(key);
  if (!match || Number(match[2]) > 2147483647) return null;

  const id = Number(match[2]);
  if (match[1]) return unfinishedPrograms(db).where("pr.program_id", id).first("pr.program_name as title");
  return openProblems(db).where("o.problem_id", id).first("o.title");
}

module.exports = { listBoardProjects, findBoardProject };
