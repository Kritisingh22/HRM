const mongoose = require('mongoose');
const User = require('../models/User');
const Employee = require('../models/Employee');

async function clear() {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error('MONGODB_URI environment variable is not set');
    process.exit(1);
  }
  await mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 10000,
  });
  await User.deleteMany({ email: /cyethack\.demo/ });
  await Employee.deleteMany({ employeeId: /DEMO-/ });
  console.log('Cleared demo data');
  await mongoose.disconnect();
}

clear().catch(console.error);