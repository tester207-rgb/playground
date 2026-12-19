import { eq, sql } from "drizzle-orm";
import { db } from "~/db";
import { courses, enrollments, purchases, type CourseStatus } from "~/db/schema";

// ─── Instructor Analytics Service ───
// Read-only, all-time metrics across the courses an instructor owns.
// Uses positional parameters (project convention).

export type CourseAnalytics = {
  courseId: number;
  title: string;
  status: CourseStatus;
  studentCount: number;
  revenueCents: number;
};

export type InstructorDashboard = {
  summary: {
    studentCount: number;
    revenueCents: number;
  };
  courses: CourseAnalytics[];
};

export function getInstructorDashboard(
  instructorId: number
): InstructorDashboard {
  const ownedCourses = db
    .select({
      courseId: courses.id,
      title: courses.title,
      status: courses.status,
    })
    .from(courses)
    .where(eq(courses.instructorId, instructorId))
    .all();

  const studentCounts = new Map(
    db
      .select({
        courseId: enrollments.courseId,
        count: sql<number>`count(*)`,
      })
      .from(enrollments)
      .innerJoin(courses, eq(enrollments.courseId, courses.id))
      .where(eq(courses.instructorId, instructorId))
      .groupBy(enrollments.courseId)
      .all()
      .map((row) => [row.courseId, row.count])
  );

  const revenue = new Map(
    db
      .select({
        courseId: purchases.courseId,
        total: sql<number>`sum(${purchases.amountPaid})`,
      })
      .from(purchases)
      .innerJoin(courses, eq(purchases.courseId, courses.id))
      .where(eq(courses.instructorId, instructorId))
      .groupBy(purchases.courseId)
      .all()
      .map((row) => [row.courseId, row.total])
  );

  const courseRows: CourseAnalytics[] = ownedCourses.map((course) => ({
    ...course,
    studentCount: studentCounts.get(course.courseId) ?? 0,
    revenueCents: revenue.get(course.courseId) ?? 0,
  }));
  courseRows.sort((a, b) => b.revenueCents - a.revenueCents);

  return {
    summary: {
      studentCount: courseRows.reduce((sum, c) => sum + c.studentCount, 0),
      revenueCents: courseRows.reduce((sum, c) => sum + c.revenueCents, 0),
    },
    courses: courseRows,
  };
}
