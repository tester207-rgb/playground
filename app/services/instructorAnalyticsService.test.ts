import { describe, it, expect, beforeEach, vi } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import * as schema from "~/db/schema";

let testDb: ReturnType<typeof createTestDb>;
let base: ReturnType<typeof seedBaseData>;

vi.mock("~/db", () => ({
  get db() {
    return testDb;
  },
}));

// Import after mock so the module picks up our test db
import { getInstructorDashboard } from "./instructorAnalyticsService";

let userCounter = 0;

function addStudent() {
  userCounter++;
  return testDb
    .insert(schema.users)
    .values({
      name: `Student ${userCounter}`,
      email: `student${userCounter}@example.com`,
      role: schema.UserRole.Student,
    })
    .returning()
    .get();
}

function addCourse(
  instructorId: number,
  title: string,
  status: schema.CourseStatus = schema.CourseStatus.Published
) {
  return testDb
    .insert(schema.courses)
    .values({
      title,
      slug: title.toLowerCase().replace(/\s+/g, "-"),
      description: "desc",
      salesCopy: "copy",
      instructorId,
      categoryId: base.category.id,
      status,
    })
    .returning()
    .get();
}

function enroll(userId: number, courseId: number) {
  testDb.insert(schema.enrollments).values({ userId, courseId }).run();
}

function purchase(userId: number, courseId: number, amountPaid: number) {
  return testDb
    .insert(schema.purchases)
    .values({ userId, courseId, amountPaid })
    .returning()
    .get();
}

describe("getInstructorDashboard", () => {
  beforeEach(() => {
    testDb = createTestDb();
    base = seedBaseData(testDb);
  });

  it("counts paid, free and coupon-redeemed enrollments as students", () => {
    const paid = addStudent();
    const free = addStudent();
    const redeemer = addStudent();
    const teamBuyer = addStudent();

    purchase(paid.id, base.course.id, 4900);
    enroll(paid.id, base.course.id);

    enroll(free.id, base.course.id);

    const team = testDb.insert(schema.teams).values({}).returning().get();
    const teamPurchase = purchase(teamBuyer.id, base.course.id, 20000);
    testDb
      .insert(schema.coupons)
      .values({
        teamId: team.id,
        courseId: base.course.id,
        code: "TEAM-1",
        purchaseId: teamPurchase.id,
        redeemedByUserId: redeemer.id,
        redeemedAt: new Date().toISOString(),
      })
      .run();
    enroll(redeemer.id, base.course.id);

    const dashboard = getInstructorDashboard(base.instructor.id);

    expect(dashboard.summary.studentCount).toBe(3);
    expect(dashboard.courses).toHaveLength(1);
    expect(dashboard.courses[0].studentCount).toBe(3);
  });

  it("sums actual amount paid, counting a team purchase once and coupon redemptions not at all", () => {
    const buyer = addStudent();
    const teamBuyer = addStudent();
    const redeemerA = addStudent();
    const redeemerB = addStudent();

    // PPP-discounted individual purchase
    purchase(buyer.id, base.course.id, 2450);
    enroll(buyer.id, base.course.id);

    const team = testDb.insert(schema.teams).values({}).returning().get();
    const teamPurchase = purchase(teamBuyer.id, base.course.id, 15000);
    for (const [i, redeemer] of [redeemerA, redeemerB].entries()) {
      testDb
        .insert(schema.coupons)
        .values({
          teamId: team.id,
          courseId: base.course.id,
          code: `TEAM-${i}`,
          purchaseId: teamPurchase.id,
          redeemedByUserId: redeemer.id,
          redeemedAt: new Date().toISOString(),
        })
        .run();
      enroll(redeemer.id, base.course.id);
    }

    const dashboard = getInstructorDashboard(base.instructor.id);

    expect(dashboard.courses[0].revenueCents).toBe(17450);
    expect(dashboard.summary.revenueCents).toBe(17450);
  });

  it("never includes other instructors' courses or their figures", () => {
    const otherInstructor = testDb
      .insert(schema.users)
      .values({
        name: "Other Instructor",
        email: "other@example.com",
        role: schema.UserRole.Instructor,
      })
      .returning()
      .get();
    const otherCourse = addCourse(otherInstructor.id, "Other Course");
    const student = addStudent();
    purchase(student.id, otherCourse.id, 9900);
    enroll(student.id, otherCourse.id);

    const dashboard = getInstructorDashboard(base.instructor.id);

    expect(dashboard.courses.map((c) => c.courseId)).toEqual([base.course.id]);
    expect(dashboard.summary).toEqual({ studentCount: 0, revenueCents: 0 });
  });

  it("sorts courses by revenue, highest first, including draft and archived courses", () => {
    const draft = addCourse(base.instructor.id, "Draft Course", schema.CourseStatus.Draft);
    const archived = addCourse(
      base.instructor.id,
      "Archived Course",
      schema.CourseStatus.Archived
    );
    const student = addStudent();
    purchase(student.id, base.course.id, 1000);
    purchase(student.id, archived.id, 5000);
    purchase(student.id, draft.id, 3000);

    const dashboard = getInstructorDashboard(base.instructor.id);

    expect(
      dashboard.courses.map((c) => [c.title, c.status, c.revenueCents])
    ).toEqual([
      ["Archived Course", schema.CourseStatus.Archived, 5000],
      ["Draft Course", schema.CourseStatus.Draft, 3000],
      ["Test Course", schema.CourseStatus.Published, 1000],
    ]);
  });

  it("returns an empty list and a zero summary for an instructor with no courses", () => {
    const newInstructor = testDb
      .insert(schema.users)
      .values({
        name: "New Instructor",
        email: "new@example.com",
        role: schema.UserRole.Instructor,
      })
      .returning()
      .get();

    const dashboard = getInstructorDashboard(newInstructor.id);

    expect(dashboard).toEqual({
      summary: { studentCount: 0, revenueCents: 0 },
      courses: [],
    });
  });
});
