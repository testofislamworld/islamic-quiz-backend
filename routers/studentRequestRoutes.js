const express = require("express");
const studentRequestController = require("../controllers/studentRequestControllers");
const auth = require("../middleware/auth");
const admin = require("../middleware/admin");
const router = express.Router();

////////////////////////////////////////////////////////
///////// GET ALL LEVELS WITH PENDING STUDENTS /////////
////////////////////////////////////////////////////////
router.route("/").get(auth, admin, studentRequestController.getStudentRequests);

////////////////////////////////////////////////////////
//////// ACCEPT ALL PENDING STUDENTS OF A LEVEL ////////
////////////////////////////////////////////////////////
router
  .route("/:levelId/accept-all")
  .post(auth, admin, studentRequestController.acceptAllStudents);

////////////////////////////////////////////////////////
///////// ACCEPT ONE STUDENT FOR THE NEXT LEVEL ////////
////////////////////////////////////////////////////////
router
  .route("/:levelId/accept/:userId")
  .post(auth, admin, studentRequestController.acceptStudent);

module.exports = router;
