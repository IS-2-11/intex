"use strict";

function openProjects(db) {
  return db("open_problem as o")
    .where("o.status", "open")
    .where("o.posted_at", "<=", db.fn.now())
    .where((query) => {
      query.whereNull("o.apply_by")
        .orWhere("o.apply_by", ">=", db.raw("(CURRENT_TIMESTAMP AT TIME ZONE 'Pacific/Guadalcanal')::date"));
    });
}

function findOpenProject(db, projectId) {
  if (typeof projectId !== "string" || !/^[1-9]\d{0,9}$/.test(projectId) || Number(projectId) > 2147483647) {
    return null;
  }
  return openProjects(db).where("o.problem_id", Number(projectId)).first("o.title");
}

module.exports = { openProjects, findOpenProject };
