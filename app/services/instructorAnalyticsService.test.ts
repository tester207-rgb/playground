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

let positionCounter = 0;

function addQuiz(courseId: number) {
  positionCounter++;
  const mod = testDb
    .insert(schema.modules)
    .values({ courseId, title: `Module ${positionCounter}`, position: positionCounter })
    .returning()
    .get();
  const lesson = testDb
    .insert(schema.lessons)
    .values({ moduleId: mod.id, title: `Lesson ${positionCounter}`, position: 1 })
    .returning()
    .get();
  return testDb
    .insert(schema.quizzes)
    .values({ lessonId: lesson.id, title: `Quiz ${positionCounter}`, passingScore: 0.7 })
    .returning()
    .get();
}

function attempt(userId: number, quizId: number, score: number, passed: boolean) {
  testDb.insert(schema.quizAttempts).values({ userId, quizId, score, passed }).run();
}

function addLessons(courseId: number, count: number) {
  const mod = testDb
    .insert(schema.modules)
    .values({ courseId, title: "Module", position: 1 })
    .returning()
    .get();
  return Array.from({ length: count }, (_, i) =>
    testDb
      .insert(schema.lessons)
      .values({ moduleId: mod.id, title: `Lesson ${i + 1}`, position: i + 1 })
      .returning()
      .get()
  );
}

function recordProgress(
  userId: number,
  lessonId: number,
  status: schema.LessonProgressStatus = schema.LessonProgressStatus.Completed
) {
  testDb.insert(schema.lessonProgress).values({ userId, lessonId, status }).run();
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

  it("counts only students who completed every lesson as completed", () => {
    const lessons = addLessons(base.course.id, 2);
    const finisher = addStudent();
    const partial = addStudent();
    const inProgress = addStudent();
    for (const s of [finisher, partial, inProgress]) enroll(s.id, base.course.id);

    recordProgress(finisher.id, lessons[0].id);
    recordProgress(finisher.id, lessons[1].id);
    recordProgress(partial.id, lessons[0].id);
    recordProgress(inProgress.id, lessons[0].id);
    recordProgress(
      inProgress.id,
      lessons[1].id,
      schema.LessonProgressStatus.InProgress
    );

    const dashboard = getInstructorDashboard(base.instructor.id);

    expect(dashboard.courses[0].completionRate).toBeCloseTo(1 / 3);
    expect(dashboard.summary.completionRate).toBeCloseTo(1 / 3);
  });

  it("counts partly finished students toward average progress but not completion", () => {
    const lessons = addLessons(base.course.id, 4);
    const finisher = addStudent();
    const halfway = addStudent();
    const notStarted = addStudent();
    for (const s of [finisher, halfway, notStarted]) enroll(s.id, base.course.id);

    for (const lesson of lessons) recordProgress(finisher.id, lesson.id);
    recordProgress(halfway.id, lessons[0].id);
    recordProgress(halfway.id, lessons[1].id);

    const dashboard = getInstructorDashboard(base.instructor.id);

    // (1 + 0.5 + 0) / 3
    expect(dashboard.courses[0].averageProgress).toBeCloseTo(0.5);
    expect(dashboard.courses[0].completionRate).toBeCloseTo(1 / 3);
    expect(dashboard.summary.averageProgress).toBeCloseTo(0.5);
  });

  it("returns null completion and progress for zero-lesson and zero-enrollment courses and leaves them out of the summary", () => {
    const noLessons = addCourse(base.instructor.id, "No Lessons");
    const noEnrollments = addCourse(base.instructor.id, "No Enrollments");
    addLessons(noEnrollments.id, 3);
    const lessons = addLessons(base.course.id, 2);

    const student = addStudent();
    enroll(student.id, noLessons.id);
    enroll(student.id, base.course.id);
    recordProgress(student.id, lessons[0].id);
    recordProgress(student.id, lessons[1].id);

    const dashboard = getInstructorDashboard(base.instructor.id);
    const byTitle = new Map(dashboard.courses.map((c) => [c.title, c]));

    for (const title of ["No Lessons", "No Enrollments"]) {
      expect(byTitle.get(title)).toMatchObject({
        completionRate: null,
        averageProgress: null,
      });
    }
    expect(dashboard.summary.completionRate).toBe(1);
    expect(dashboard.summary.averageProgress).toBe(1);
  });

  it("pools summary completion across all enrollments rather than averaging course rates", () => {
    const small = addCourse(base.instructor.id, "Small Course");
    const [smallLesson] = addLessons(small.id, 1);
    const [bigLesson] = addLessons(base.course.id, 1);

    // Small course: 1 of 1 completes (100%).
    const solo = addStudent();
    enroll(solo.id, small.id);
    recordProgress(solo.id, smallLesson.id);

    // Big course: 1 of 4 completes (25%).
    const bigStudents = [addStudent(), addStudent(), addStudent(), addStudent()];
    for (const s of bigStudents) enroll(s.id, base.course.id);
    recordProgress(bigStudents[0].id, bigLesson.id);

    const dashboard = getInstructorDashboard(base.instructor.id);

    // Pooled: 2 of 5 = 40%, not (100% + 25%) / 2 = 62.5%.
    expect(dashboard.summary.completionRate).toBeCloseTo(0.4);
    expect(dashboard.summary.averageProgress).toBeCloseTo(0.4);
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
    expect(dashboard.summary).toEqual({
      studentCount: 0,
      revenueCents: 0,
      completionRate: null,
      averageProgress: null,
      averageQuizScore: null,
      quizPassRate: null,
    });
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

  it("uses each student's best attempt for quiz score and pass rate", () => {
    const quiz = addQuiz(base.course.id);
    const retrier = addStudent();
    const struggler = addStudent();

    // Failed first, then passed: counts as a pass at the higher score
    attempt(retrier.id, quiz.id, 0.4, false);
    attempt(retrier.id, quiz.id, 0.9, true);
    // Passed-then-failed attempts never happen for struggler; only fails
    attempt(struggler.id, quiz.id, 0.5, false);
    attempt(struggler.id, quiz.id, 0.3, false);

    const dashboard = getInstructorDashboard(base.instructor.id);

    expect(dashboard.courses[0].averageQuizScore).toBeCloseTo(0.7);
    expect(dashboard.courses[0].quizPassRate).toBeCloseTo(0.5);
    expect(dashboard.summary.averageQuizScore).toBeCloseTo(0.7);
    expect(dashboard.summary.quizPassRate).toBeCloseTo(0.5);
  });

  it("averages course quiz figures across quizzes, not weighted by attempts", () => {
    const busyQuiz = addQuiz(base.course.id);
    const quietQuiz = addQuiz(base.course.id);
    const students = [addStudent(), addStudent(), addStudent()];

    // Busy quiz: three students, all pass at 1.0
    for (const s of students) attempt(s.id, busyQuiz.id, 1, true);
    // Quiet quiz: one student fails at 0.4
    attempt(students[0].id, quietQuiz.id, 0.4, false);

    const dashboard = getInstructorDashboard(base.instructor.id);

    expect(dashboard.courses[0].averageQuizScore).toBeCloseTo(0.7);
    expect(dashboard.courses[0].quizPassRate).toBeCloseTo(0.5);
  });

  it("leaves out unattempted quizzes and returns null for a course with no attempts", () => {
    const attempted = addQuiz(base.course.id);
    addQuiz(base.course.id); // nobody has tried this one
    const quietCourse = addCourse(base.instructor.id, "Quiet Course");
    addQuiz(quietCourse.id);
    const student = addStudent();
    attempt(student.id, attempted.id, 0.8, true);

    const dashboard = getInstructorDashboard(base.instructor.id);
    const byTitle = Object.fromEntries(dashboard.courses.map((c) => [c.title, c]));

    expect(byTitle["Test Course"].averageQuizScore).toBeCloseTo(0.8);
    expect(byTitle["Test Course"].quizPassRate).toBe(1);
    expect(byTitle["Quiet Course"].averageQuizScore).toBeNull();
    expect(byTitle["Quiet Course"].quizPassRate).toBeNull();
    expect(dashboard.summary.averageQuizScore).toBeCloseTo(0.8);
    expect(dashboard.summary.quizPassRate).toBe(1);
  });

  it("averages summary quiz figures across all attempted quizzes on all courses", () => {
    const second = addCourse(base.instructor.id, "Second Course");
    const quizA = addQuiz(base.course.id);
    const quizB = addQuiz(second.id);
    const quizC = addQuiz(second.id);
    const student = addStudent();
    attempt(student.id, quizA.id, 0.9, true);
    attempt(student.id, quizB.id, 0.6, false);
    attempt(student.id, quizC.id, 0.3, false);

    const dashboard = getInstructorDashboard(base.instructor.id);

    // Per-quiz mean (0.9 + 0.6 + 0.3) / 3, not mean of course means (0.9 + 0.45) / 2
    expect(dashboard.summary.averageQuizScore).toBeCloseTo(0.6);
    expect(dashboard.summary.quizPassRate).toBeCloseTo(1 / 3);
  });

  it("never lets other instructors' quizzes affect quiz figures", () => {
    const otherInstructor = testDb
      .insert(schema.users)
      .values({
        name: "Other Instructor",
        email: "other@example.com",
        role: schema.UserRole.Instructor,
      })
      .returning()
      .get();
    const otherQuiz = addQuiz(addCourse(otherInstructor.id, "Other Course").id);
    const student = addStudent();
    attempt(student.id, otherQuiz.id, 1, true);

    const dashboard = getInstructorDashboard(base.instructor.id);

    expect(dashboard.courses[0].averageQuizScore).toBeNull();
    expect(dashboard.summary.averageQuizScore).toBeNull();
    expect(dashboard.summary.quizPassRate).toBeNull();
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
      summary: {
        studentCount: 0,
        revenueCents: 0,
        completionRate: null,
        averageProgress: null,
        averageQuizScore: null,
        quizPassRate: null,
      },
      courses: [],
    });
    expect(dashboard.summary.averageQuizScore).toBeNull();
    expect(dashboard.summary.quizPassRate).toBeNull();
  });
});
