import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { POST } from "@/app/api/public/forms/[slug]/submit/route";
import { db, schema } from "@/server/db";
import { key, makeWorkspace, publishedForm, tokenFor } from "./helpers";

it("reiht über das öffentliche Formular genau eine Teamnachricht ein", async () => {
  const { workspace, user } = await makeWorkspace("Smoke");
  const form = await publishedForm(workspace.id, user.id);
  await db.update(schema.forms).set({ notifyEmails: ["team@example.invalid"] }).where(eq(schema.forms.id, form.id));
  const body = JSON.stringify({
    answers: { name: "Smoke", email: "smoke@example.invalid" },
    ...tokenFor(form.id), clientKey: key(),
  });
  const origin = "http://localhost:4700";
  const { slug } = form;
  for (let attempt = 0; attempt < 2; attempt++) {
    const req = new Request(`${origin}/api/public/forms/${slug}/submit`, {
      method: "POST", headers: { origin, "content-type": "application/json" }, body,
    });
    const res = await POST(req, { params: Promise.resolve({ slug }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  }
  const rows = await db.select().from(schema.submissions).where(eq(schema.submissions.formId, form.id));
  expect(rows).toHaveLength(1);
  const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.idempotencyKey, `sub:${rows[0].id}:notify`));
  expect(jobs).toMatchObject([{ type: "notify.submission", status: "queued", payload: { submissionId: rows[0].id } }]);
});
