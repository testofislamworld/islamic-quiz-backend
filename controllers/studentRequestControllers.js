const mongoose = require("mongoose");
const { UserProgression } = require("../modal/UserProgression");
const { Category } = require("../modal/Category");
const { Quiz } = require("../modal/Quiz");
const { User } = require("../modal/User");
const { LuckyDraw } = require("../modal/LuckDraw");
const tryCatchHandler = require("../utils/tryCatch");

////////////////////////////////////////
////////////// HELPERS /////////////////
////////////////////////////////////////

// Levels are categories in creation order (same order the lucky draw uses).
async function getLevels() {
  const [categories, quizzes] = await Promise.all([
    Category.find().select("name createdAt").sort({ createdAt: 1 }).lean(),
    Quiz.find().select("quiz_category createdAt").sort({ createdAt: 1 }).lean()
  ]);

  const levels = categories.map((category) => ({
    _id: category._id,
    name: category.name,
    quizIds: quizzes
      .filter((quiz) => String(quiz.quiz_category) === String(category._id))
      .map((quiz) => quiz._id)
  }));

  levels.forEach((level, index) => {
    level.next = levels[index + 1] || null;
  });

  return levels;
}

// Why students of this level cannot be accepted (null = they can be).
function getBlockedReason(level) {
  if (!level.next) return "LAST_LEVEL";
  if (level.next.quizIds.length === 0) return "NEXT_LEVEL_HAS_NO_QUIZ";
  return null;
}

// The date the student passed the level, or null if they have not passed it.
function getPassedAt(progression, level) {
  const completion = (progression.categoryCompletions || []).find(
    (item) => String(item.category) === String(level._id)
  );

  const passedQuizzes = level.quizIds.map((quizId) =>
    (progression.completedQuizzes || []).find(
      (item) =>
        String(item.quiz_id) === String(quizId) &&
        item.completed &&
        item.score === 100
    )
  );
  const passedAll = passedQuizzes.length > 0 && passedQuizzes.every(Boolean);

  if (!completion && !passedAll) return null;

  if (passedAll) {
    const times = passedQuizzes
      .filter((item) => item.completedAt)
      .map((item) => new Date(item.completedAt).getTime());
    if (times.length > 0) return new Date(Math.max(...times));
  }

  return (completion && completion.completedAt) || progression.updatedAt;
}

// Passed this level, but the next level is not unlocked yet.
function getPendingProgressions(progressions, level) {
  return progressions
    .map((progression) => ({
      progression,
      passedAt: getPassedAt(progression, level)
    }))
    .filter(({ progression, passedAt }) => {
      if (!passedAt) return false;
      if (!level.next) return true;
      return !(progression.unlockedCategories || []).some(
        (id) => String(id) === String(level.next._id)
      );
    });
}

// Progressions of active users only. Each one has its user attached.
async function getActiveProgressions(filter = {}) {
  const progressions = await UserProgression.find(filter)
    .select(
      "user_id completedQuizzes unlockedCategories categoryCompletions updatedAt"
    )
    .lean();

  const users = await User.find({
    _id: { $in: progressions.map((item) => item.user_id) },
    status: "active"
  })
    .select("first_name last_name email image")
    .lean();
  const usersById = new Map(users.map((user) => [String(user._id), user]));

  return progressions
    .filter((item) => usersById.has(String(item.user_id)))
    .map((item) => ({ ...item, user: usersById.get(String(item.user_id)) }));
}

// Unlocks the next level for the given pending students.
async function acceptPending(level, pending) {
  if (pending.length === 0) return 0;

  const progressionIds = pending.map(({ progression }) => progression._id);
  const userIds = pending.map(({ progression }) => progression.user_id);

  // 1. Take them out of this level's lucky draw first, so that they cannot
  //    win it later and be moved back to an earlier level.
  const draws = await LuckyDraw.find({
    category: level._id,
    status: "scheduled"
  }).select("_id");
  const drawIds = draws.map((draw) => draw._id);

  if (drawIds.length > 0) {
    await LuckyDraw.updateMany(
      { _id: { $in: drawIds } },
      { $pull: { eligibleUsers: { $in: userIds } } }
    );
    await UserProgression.updateMany(
      { _id: { $in: progressionIds } },
      { $set: { "luckyDrawParticipation.$[item].eligible": false } },
      {
        arrayFilters: [
          { "item.luckyDraw": { $in: drawIds }, "item.won": { $ne: true } }
        ]
      }
    );
  }

  // 2. Older students may not have a completion record for this level.
  await Promise.all(
    pending.map(({ progression, passedAt }) =>
      UserProgression.updateOne(
        {
          _id: progression._id,
          "categoryCompletions.category": { $ne: level._id }
        },
        {
          $push: {
            categoryCompletions: { category: level._id, completedAt: passedAt }
          }
        }
      )
    )
  );

  // 3. Unlock the next level and its first quiz. The filter skips anyone who
  //    got the next level in the meantime (double click, lucky draw win).
  const firstQuizId = level.next.quizIds[0];
  const result = await UserProgression.updateMany(
    {
      _id: { $in: progressionIds },
      unlockedCategories: { $ne: level.next._id }
    },
    {
      $addToSet: {
        unlockedCategories: level.next._id,
        unlockedQuizzes: firstQuizId
      },
      $set: {
        currentCategory: level.next._id,
        currentQuiz: firstQuizId,
        "categoryCompletions.$[item].manuallyAccepted": true,
        "categoryCompletions.$[item].acceptedAt": new Date()
      }
    },
    { arrayFilters: [{ "item.category": level._id }] }
  );

  return result.modifiedCount;
}

// Finds the level and checks that its students can be accepted.
// Sends the error response itself and returns null when they cannot.
async function getAcceptableLevel(req, res) {
  const { levelId } = req.params;
  const level = mongoose.isValidObjectId(levelId)
    ? (await getLevels()).find((item) => String(item._id) === levelId)
    : null;

  if (!level) {
    res.status(404).json({ success: 0, message: "Level not found" });
    return null;
  }

  const blockedReason = getBlockedReason(level);
  if (blockedReason) {
    res.status(400).json({
      success: 0,
      message:
        blockedReason === "LAST_LEVEL"
          ? "This is the last level. There is no next level to unlock."
          : "The next level has no quiz yet. Add a quiz to it first."
    });
    return null;
  }

  return level;
}

////////////////////////////////////////////////////////
///////// GET ALL LEVELS WITH PENDING STUDENTS /////////
////////////////////////////////////////////////////////
exports.getStudentRequests = tryCatchHandler(async (req, res) => {
  const [levels, progressions] = await Promise.all([
    getLevels(),
    getActiveProgressions()
  ]);

  const data = levels.map((level, index) => {
    const students = getPendingProgressions(progressions, level)
      .map(({ progression, passedAt }) => ({
        _id: progression.user._id,
        first_name: progression.user.first_name,
        last_name: progression.user.last_name,
        email: progression.user.email,
        image: progression.user.image,
        passedAt
      }))
      .sort((a, b) => new Date(a.passedAt) - new Date(b.passedAt));

    const blockedReason = getBlockedReason(level);

    return {
      _id: level._id,
      levelNumber: index + 1,
      name: level.name,
      nextLevel: level.next
        ? { _id: level.next._id, name: level.next.name }
        : null,
      canAccept: !blockedReason,
      blockedReason,
      total: students.length,
      students
    };
  });

  return res.status(200).json({
    success: 1,
    message: "Student requests retrieved successfully",
    data
  });
});

////////////////////////////////////////////////////////
///////// ACCEPT ONE STUDENT FOR THE NEXT LEVEL ////////
////////////////////////////////////////////////////////
exports.acceptStudent = tryCatchHandler(async (req, res) => {
  const level = await getAcceptableLevel(req, res);
  if (!level) return;

  const { userId } = req.params;
  const progressions = mongoose.isValidObjectId(userId)
    ? await getActiveProgressions({ user_id: userId })
    : [];
  const pending = getPendingProgressions(progressions, level);
  const accepted = await acceptPending(level, pending);

  if (accepted === 0) {
    return res.status(400).json({
      success: 0,
      message: "This student is not pending in this level"
    });
  }

  return res.status(200).json({
    success: 1,
    message: "Student accepted for the next level",
    data: { accepted }
  });
});

////////////////////////////////////////////////////////
//////// ACCEPT ALL PENDING STUDENTS OF A LEVEL ////////
////////////////////////////////////////////////////////
exports.acceptAllStudents = tryCatchHandler(async (req, res) => {
  const level = await getAcceptableLevel(req, res);
  if (!level) return;

  const pending = getPendingProgressions(await getActiveProgressions(), level);
  const accepted = await acceptPending(level, pending);

  if (accepted === 0) {
    return res.status(400).json({
      success: 0,
      message: "No pending students in this level"
    });
  }

  return res.status(200).json({
    success: 1,
    message: `${accepted} student(s) accepted for the next level`,
    data: { accepted }
  });
});
