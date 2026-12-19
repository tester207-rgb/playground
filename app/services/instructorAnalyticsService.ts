import { and, eq, sql } from "drizzle-orm";
import { db } from "~/db";
import {
  courses,
  enrollments,
  lessonProgress,
  lessons,
  modules,
  purchases,
  quizAttempts,
  quizzes,
  LessonProgressStatus,
  type CourseStatus,
} from "~/db/schema";

// ─── Instructor Analytics Service ───
// Read-only, all-time metrics across the courses an instructor owns.
// Uses positional parameters (project convention).

// Ratios are null when the metric can't be computed (no data to divide by).
export type AnalyticsMetrics = {
  studentCount: number;
  revenueCents: number;
  completionRate: number | null;
  averageProgress: number | null;
  averageQuizScore: number | null;
  quizPassRate: number | null;
};

export type CourseAnalytics = AnalyticsMetrics & {
  courseId: number;
  title: string;
  status: CourseStatus;
};

export type InstructorDashboard = {
  summary: AnalyticsMetrics;
  courses: CourseAnalytics[];
};

// Turns a per-course grouped query into a courseId → value lookup.
function byCourse<T>(rows: { courseId: number; value: T }[]): Map<number, T> {
  return new Map(rows.map((row) => [row.courseId, row.value]));
}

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

  const studentCounts = byCourse(
    db
      .select({
        courseId: enrollments.courseId,
        value: sql<number>`count(*)`,
      })
      .from(enrollments)
      .innerJoin(courses, eq(enrollments.courseId, courses.id))
      .where(eq(courses.instructorId, instructorId))
      .groupBy(enrollments.courseId)
      .all()
  );

  const revenue = byCourse(
    db
      .select({
        courseId: purchases.courseId,
        value: sql<number>`sum(${purchases.amountPaid})`,
      })
      .from(purchases)
      .innerJoin(courses, eq(purchases.courseId, courses.id))
      .where(eq(courses.instructorId, instructorId))
      .groupBy(purchases.courseId)
      .all()
  );

  const progress = getCompletionProgress(instructorId);
  const quizStats = getQuizStats(instructorId);

  const courseRows: CourseAnalytics[] = ownedCourses.map((course) => {
    const tally = progress.get(course.courseId);
    const courseQuizzes = quizStats.filter(
      (q) => q.courseId === course.courseId
    );
    return {
      ...course,
      studentCount: studentCounts.get(course.courseId) ?? 0,
      revenueCents: revenue.get(course.courseId) ?? 0,
      completionRate: tally ? tally.completed / tally.enrollments : null,
      averageProgress: tally ? tally.progressSum / tally.enrollments : null,
      averageQuizScore: mean(courseQuizzes.map((q) => q.averageScore)),
      quizPassRate: mean(courseQuizzes.map((q) => q.passRate)),
    };
  });
  courseRows.sort((a, b) => b.revenueCents - a.revenueCents);

  return {
    summary: {
      studentCount: courseRows.reduce((sum, c) => sum + c.studentCount, 0),
      revenueCents: courseRows.reduce((sum, c) => sum + c.revenueCents, 0),
      ...pooledCompletion(progress),
      averageQuizScore: mean(quizStats.map((q) => q.averageScore)),
      quizPassRate: mean(quizStats.map((q) => q.passRate)),
    },
    courses: courseRows,
  };
}

type CompletionTally = {
  enrollments: number;
  completed: number;
  // Sum over enrollments of completed lessons / total lessons.
  progressSum: number;
};

// Completion is computed live against the lessons currently in each course;
// enrollments.completedAt is ignored because nothing in the app writes it.
// Courses with no lessons or no enrollments are absent from the map.
function getCompletionProgress(
  instructorId: number
): Map<number, CompletionTally> {
  const lessonCounts = byCourse(
    db
      .select({
        courseId: modules.courseId,
        value: sql<number>`count(${lessons.id})`,
      })
      .from(lessons)
      .innerJoin(modules, eq(lessons.moduleId, modules.id))
      .innerJoin(courses, eq(modules.courseId, courses.id))
      .where(eq(courses.instructorId, instructorId))
      .groupBy(modules.courseId)
      .all()
  );

  const perEnrollment = db
    .select({
      courseId: enrollments.courseId,
      completedLessons: sql<number>`count(distinct ${lessonProgress.lessonId})`,
    })
    .from(enrollments)
    .innerJoin(courses, eq(enrollments.courseId, courses.id))
    .leftJoin(modules, eq(modules.courseId, enrollments.courseId))
    .leftJoin(lessons, eq(lessons.moduleId, modules.id))
    .leftJoin(
      lessonProgress,
      and(
        eq(lessonProgress.lessonId, lessons.id),
        eq(lessonProgress.userId, enrollments.userId),
        eq(lessonProgress.status, LessonProgressStatus.Completed)
      )
    )
    .where(eq(courses.instructorId, instructorId))
    .groupBy(enrollments.id)
    .all();

  const tallies = new Map<number, CompletionTally>();
  for (const row of perEnrollment) {
    const totalLessons = lessonCounts.get(row.courseId) ?? 0;
    if (totalLessons === 0) continue;
    const tally = tallies.get(row.courseId) ?? {
      enrollments: 0,
      completed: 0,
      progressSum: 0,
    };
    tally.enrollments++;
    if (row.completedLessons >= totalLessons) tally.completed++;
    tally.progressSum += row.completedLessons / totalLessons;
    tallies.set(row.courseId, tally);
  }
  return tallies;
}

// Pooled over every enrollment in computable courses, not averaged per course.
function pooledCompletion(tallies: Map<number, CompletionTally>): {
  completionRate: number | null;
  averageProgress: number | null;
} {
  let enrollmentCount = 0;
  let completed = 0;
  let progressSum = 0;
  for (const tally of tallies.values()) {
    enrollmentCount += tally.enrollments;
    completed += tally.completed;
    progressSum += tally.progressSum;
  }
  if (enrollmentCount === 0) {
    return { completionRate: null, averageProgress: null };
  }
  return {
    completionRate: completed / enrollmentCount,
    averageProgress: progressSum / enrollmentCount,
  };
}

type QuizStats = {
  quizId: number;
  courseId: number;
  averageScore: number;
  passRate: number;
};

// Per-quiz figures from each student's best (highest-scoring) attempt,
// matching getBestAttempt. Quizzes with no attempts are omitted.
function getQuizStats(instructorId: number): QuizStats[] {
  const attempts = db
    .select({
      quizId: quizAttempts.quizId,
      courseId: courses.id,
      userId: quizAttempts.userId,
      score: quizAttempts.score,
      passed: quizAttempts.passed,
    })
    .from(quizAttempts)
    .innerJoin(quizzes, eq(quizAttempts.quizId, quizzes.id))
    .innerJoin(lessons, eq(quizzes.lessonId, lessons.id))
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .innerJoin(courses, eq(modules.courseId, courses.id))
    .where(eq(courses.instructorId, instructorId))
    .all();

  type BestAttempt = { score: number; passed: boolean };
  const quizzesById = new Map<
    number,
    { courseId: number; bestAttemptByUser: Map<number, BestAttempt> }
  >();
  for (const attempt of attempts) {
    let quiz = quizzesById.get(attempt.quizId);
    if (!quiz) {
      quiz = { courseId: attempt.courseId, bestAttemptByUser: new Map() };
      quizzesById.set(attempt.quizId, quiz);
    }
    const currentBest = quiz.bestAttemptByUser.get(attempt.userId);
    if (!currentBest || attempt.score > currentBest.score) {
      quiz.bestAttemptByUser.set(attempt.userId, {
        score: attempt.score,
        passed: attempt.passed,
      });
    }
  }

  return [...quizzesById.entries()].map(
    ([quizId, { courseId, bestAttemptByUser }]) => {
      const bestAttempts = [...bestAttemptByUser.values()];
      const studentCount = bestAttempts.length;
      return {
        quizId,
        courseId,
        averageScore:
          bestAttempts.reduce((sum, attempt) => sum + attempt.score, 0) /
          studentCount,
        passRate:
          bestAttempts.filter((attempt) => attempt.passed).length /
          studentCount,
      };
    }
  );
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}
