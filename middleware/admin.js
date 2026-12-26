const { User } = require("../modal/User");

// Use after the auth middleware: allows only active users whose role is "admin".
module.exports = async function (req, res, next) {
  try {
    const user = await User.findById(req.user.user_id).select("role status");
    if (!user || user.role !== "admin" || user.status !== "active") {
      return res.status(403).json({
        success: 0,
        message: "Access denied. Admin only."
      });
    }
    next();
  } catch (error) {
    next(error);
  }
};
