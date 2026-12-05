require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { allowedOrigins } = require('./utils/allowedOrigins');
const cookieParser = require('cookie-parser');

const app = express();

const allowedOr = allowedOrigins(process.env.ALLOWED_ORIGINS);
const serverPort = process.env.SERVER_PORT;

app.use(cors({
    origin: allowedOr,
    credentials: true
}));

app.use(cookieParser());

app.use(express.json());

// Every request arrives from proxy's IP, which is same for everyone, coutning tries for everyone
// Trust proxy so we read the real client IP so it's distinct for every user
app.set('trust proxy', 1); 

// Wiring up all the routes/endpoints
const authRoutes = require('./routes/authRoutes');
const studentRoutes = require('./routes/studentRoutes');
const companyRoutes = require('./routes/companyRoutes');
const taskRoutes = require('./routes/taskRoutes');
const proposalRoutes = require('./routes/proposalRoutes');
const publicStudentRoutes = require('./routes/publicStudentRoutes');
const assignmentRoutes = require('./routes/assignmentRoutes');
const submissionRoutes = require('./routes/submissionRoutes');

app.use('/api/auth', authRoutes);
app.use('/api/student', studentRoutes);
app.use('/api/company', companyRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/proposals', proposalRoutes);
app.use('/api/students', publicStudentRoutes);
app.use('/api/assignments', assignmentRoutes);
app.use('/api/submissions', submissionRoutes);


if (require.main === module) {
    app.listen(serverPort, () => {
        console.log(`server running on: ${serverPort}`);
    });
}

app.use((err, req, res, next) => {
    // Multer errors (file too large etc.) are client mistakes
    const status = err.status || (err.name === 'MulterError' ? 400 : 500);
    if (status === 500) console.error(err);
    res.status(status).json({ message: status === 500 ? 'Something went wrong on our end. Please try again in a few seconds.' : err.message });
});

module.exports = app;
