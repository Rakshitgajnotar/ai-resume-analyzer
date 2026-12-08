require('dotenv').config();
const { Worker } = require('bullmq');
const mongoose = require('mongoose');
const IORedis = require('ioredis');
const Analysis = require('./src/models/Analysis');
const { analyzeResume } = require('./src/services/ai.service');

// Check if Redis is configured
if (!process.env.REDIS_URL) {
  console.log('[Worker] REDIS_URL is not configured in .env.');
  console.log('[Worker] You do NOT need to run worker.js! The backend server (npm run dev) automatically processes analyses in-process.');
  console.log('[Worker] If you wish to use an external BullMQ worker, configure REDIS_URL in backend/.env.');
  process.exit(0);
}

// Database connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/resume')
  .then(() => console.log('Worker connected to MongoDB'))
  .catch((err) => {
    console.error('MongoDB connection error:', err);
    process.exit(1);
  });

const connection = new IORedis(process.env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  keepAlive: 10000,
  tls: process.env.REDIS_URL.startsWith('rediss://') ? { rejectUnauthorized: false } : undefined,
  retryStrategy(times) {
    return Math.min(times * 50, 2000);
  }
});
connection.on('error', (err) => {
  if (err.code === 'ECONNRESET' || err.message?.includes('ECONNRESET')) return;
  console.error('Worker Redis error:', err.message);
});

console.log('Worker started. Listening for jobs on "resume-analysis" queue...');

const worker = new Worker('resume-analysis', async (job) => {
  const { analysisId } = job.data;
  console.log(`Processing job for analysis ${analysisId}`);
  
  const analysis = await Analysis.findOneAndUpdate(
    { _id: analysisId, status: 'pending' },
    { status: 'processing' },
    { new: true }
  );
  if (!analysis) {
    console.log(`Analysis ${analysisId} already claimed or not found; skipping.`);
    return;
  }

  try {
    // Text was already extracted during upload — no need to download PDF
    const text = analysis.extractedResumeText;
    if (!text || text.trim().length === 0) {
      throw new Error('No resume text available for analysis');
    }

    // Analyze using AI
    console.log(`Analyzing resume with Gemini...`);
    const aiResult = await analyzeResume(text, analysis.jobDescription);
    
    // Save Results
    analysis.result = aiResult;
    analysis.status = 'complete';
    analysis.completedAt = new Date();
    await analysis.save();
    console.log(`Job complete for analysis ${analysisId}`);
  } catch (err) {
    console.error(`Job failed for analysis ${analysisId}:`, err);
    analysis.status = 'failed';
    analysis.error = err.message;
    await analysis.save();
    throw err; // Let BullMQ know it failed
  }
}, { connection });

worker.on('failed', (job, err) => {
  console.log(`Job ${job.id} has failed with ${err.message}`);
});
