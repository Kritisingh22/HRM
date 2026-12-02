/* ===========================================================================
  MongoDB Durable Object — holds a single MongoDB client connection
  shared across all requests routed to this DO instance.
  
  The Worker verifies JWT before forwarding requests, then attaches
  the user ID via x-user-id header. The DO reads this header and
  uses it to scope database operations to the authenticated user.
  
  Routes /db/... requests to the appropriate API handlers using MongoDB
  native driver v6+. All API endpoint paths (/api/...) are preserved for clients.
 * ===================================================================== */

const { MongoClient } = require('mongodb');

const DATABASE_NAME = 'cyethack_hr';

// ---------------------------------------------------------------------------
// MongoDB Durable Object class
// ---------------------------------------------------------------------------

class MongoDBDurableObject {
  constructor() {
    this.client = null;
    this.db = null;
    this.uri = null;
  }

  // Lazily initialize the MongoDB client on first use
  async ensureClientInitialized(clientUri) {
    if (this.client) return; // Already initialized
    if (this.uri !== clientUri) {
      this.uri = clientUri;
    }
    try {
      this.client = new MongoClient(clientUri, {
        serverSelectionTimeoutMS: 10000,
        socketTimeoutMS: 45000,
        connectTimeoutMS: 10000,
        maxPoolSize: 5,
        minPoolSize: 1,
        maxIdleTimeMS: 30000,
        waitQueueTimeoutMS: 5000,
        retryWrites: true,
        w: 'majority',
      });

      await this.client.connect();
      this.db = this.client.db(DATABASE_NAME);

      // Verify connection with a ping
      await this.db.command('ping');
      // eslint-disable-next-line no-console
      console.log('[DurableObject] MongoDB client initialized and verified (ping OK)');
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[DurableObject] Failed to initialize MongoDB client:', err.message);
      if (this.client && !this.client.isConnected()) {
        await this.client.close();
        this.client = null;
        this.db = null;
      }
      throw err;
    }
  }

  async executeOperation(collection, operation, filter, update, options) {
    if (!this.db) {
      // Try to initialize with a default URI if not already done
      // The Worker will pass the appropriate URI
      // For now, throw a helpful error
      throw new Error('[DurableObject] MongoDB not initialized. Ensure the Worker has initialized the client.');
    }
    const coll = this.db.collection(collection);
    try {
      switch (operation) {
        case 'find': return coll.find(filter, options || {}).toArray();
        case 'findOne': return coll.findOne(filter, options || {});
        case 'insertOne': return coll.insertOne(filter, options || {}); // filter is the doc
        case 'updateOne': return coll.updateOne(filter, update, options || {});
        case 'deleteOne': return coll.deleteOne(filter, options || {});
        case 'countDocuments': return coll.countDocuments(filter, options || {});
        case 'aggregate': return coll.aggregate(filter, options || []).toArray();
        default: throw new Error(`[DurableObject] Unknown operation: ${operation}`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[DurableObject] Operation', operation, 'failed:', err.message);
      throw err;
    }
  }

  async close() {
    if (this.client && this.client.isConnected()) {
      await this.client.close();
      this.client = null;
      this.db = null;
      // eslint-disable-next-line no-console
      console.log('[DurableObject] MongoDB client closed');
    }
  }
}

// ---------------------------------------------------------------------------
// Durable Object fetch handler — entry point for all requests routed to this DO
// ---------------------------------------------------------------------------

export default {
  // The fetch method receives (request, env, ctx) from the Cloudflare runtime
  async fetch(request, env, ctx) {
    // Store env reference for use in handleDbRequest
    // We assign it to the module-level or class context so handleDbRequest can use it
    // Since handleDbRequest is also a method on this class, we need to capture env
    this._env = env;

    const url = new URL(request.url);
    const pathname = url.pathname;

    // ---- /health — instant, zero-DB ————————————————————————
    if (pathname === '/health') {
      return new Response(
        JSON.stringify({ status: 'ok', time: new Date().toISOString(), database: 'cyethack_hr' }),
        { headers: { 'Content-Type': 'application/json' } }
      );
    }

    // ---- /db/... — all API routes forwarded from Worker ————————————————————————
    if (pathname.startsWith('/db/')) {
      return this.handleDbRequest(request);
    }

    // ---- Anything else — 404 ————————————————————————
    return new Response('Not found', { status: 404 });
  },

  async handleDbRequest(rawRequest) {
    const url = new URL(rawRequest.url);
    const pathname = url.pathname; // e.g., /db/employees/findOne
    const parts = pathname.split('/'); // [ '', 'db', 'employees', 'findOne' ]

    // Expected format: /db/<collection>/<operation>
    if (parts.length < 4) {
      return new Response(
        JSON.stringify({ error: 'Invalid operation path' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const collection = parts[3]; // e.g., 'employees', 'auth', 'leaves', etc.
    const operation = parts[4] || 'findOne'; // e.g., 'findOne', 'find', 'insertOne', etc.

    // Read user ID from x-user-id header (set by Worker after JWT verification)
    let userId = null;
    const userHeader = rawRequest.headers.get('x-user-id');
    if (userHeader) {
      userId = userHeader.trim();
    }

    // Parse request body for filter/update/options
    let body;
    try {
      body = await rawRequest.json();
    } catch (e) {
      body = {};
    }

    const { filter, update, options } = body || {};

    // Lazily initialize the MongoDB client if not already done.
    // The DO runs in the same Worker context as the Worker, so it can
    // access env.MONGODB_URI from Cloudflare secrets via this._env.
    if (!this.client) {
// Read the MongoDB URI from the Worker's environment bindings.
      // In production, this is set as a Wrangler secret.
      // In development without a set URI, fallback to localhost is not recommended;
      // ensure MONGODB_URI is configured in .env or Cloudflare settings.
      const uri = typeof this._env?.MONGODB_URI !== 'undefined'
        ? this._env.MONGODB_URI
        : 'mongodb://127.0.0.1:27017/cyethack_hr';

      try {
        await this.ensureClientInitialized(uri);
      } catch (initErr) {
        return new Response(
          JSON.stringify({ error: 'MongoDB client initialization failed: ' + initErr.message }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    // If userId is provided, scope the filter to the authenticated user
    // For most collections, we prepend a user filter if not already present.
    // Skip userId scoping for the 'auth' collection since login uses email/password filter.
    let effectiveFilter = filter;
    if (userId && effectiveFilter && collection !== 'auth') {
      // Check if filter already has a user/_id scope
      const filterStr = JSON.stringify(effectiveFilter);
      if (!filterStr.includes('_id') && !filterStr.includes('userId')) {
        // Scope the filter to the authenticated user's _id
        effectiveFilter = { ...effectiveFilter, userId: userId };
      }
    }
    // If userId is provided and no filter, create a basic user scoping
    // (skip for auth collection)
    if (userId && !effectiveFilter && collection !== 'auth') {
      effectiveFilter = { userId: userId };
    }

    try {
      // Execute the requested operation with the effective filter
      let result;

      // Route to the appropriate collection handler based on the collection name
      // and operation type
      // Handle authentication operations for the 'auth' collection
      if (collection === 'auth') {
        if (operation === 'findOne') {
          // Login: verify credentials (email + password)
          if (effectiveFilter && effectiveFilter.email && effectiveFilter.password) {
            const bcrypt = require('bcryptjs');
            const email = effectiveFilter.email;
            const plainPassword = effectiveFilter.password;

            // Look up user by email
            const user = await this.db.collection('users').findOne({ email: email.toLowerCase() });
            if (!user) {
              return new Response(
                JSON.stringify({ error: 'Invalid email or password' }),
                { status: 401, headers: { 'Content-Type': 'application/json' } }
              );
            }

            // Compare password
            const passwordMatch = await bcrypt.compare(plainPassword, user.passwordHash);
            if (!passwordMatch) {
              return new Response(
                JSON.stringify({ error: 'Invalid email or password' }),
                { status: 401, headers: { 'Content-Type': 'application/json' } }
              );
            }

            // Remove passwordHash from response and return user info
            const { passwordHash, ...userWithoutPassword } = user;
            return new Response(
              JSON.stringify({
                success: true,
                user: {
                  _id: userWithoutPassword._id.toString(),
                  employeeId: userWithoutPassword.employeeId,
                  fullName: userWithoutPassword.fullName,
                  email: userWithoutPassword.email,
                  role: userWithoutPassword.role,
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }
        // For other auth operations, fall through to the switch
      }

      switch (collection) {
        case 'employees':
          result = this.handleEmployeesOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'users':
          result = this.handleUsersOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'leaves':
          result = this.handleLeavesOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'payroll':
          result = this.handlePayrollOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'documents':
          result = this.handleDocumentsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'notices':
          result = this.handleNoticesOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'notifications':
          result = this.handleNotificationsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'departments':
          result = this.handleDepartmentsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'designations':
          result = this.handleDesignationsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'performance':
          result = this.handlePerformanceOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'projects':
          result = this.handleProjectsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'daily-reports':
          result = this.handleDailyReportsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'audit':
          result = this.handleAuditOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'helpdesk':
          result = this.handleHelpdeskOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'requirements':
          result = this.handleRequirementsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'sessions':
          result = this.handleSessionsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'dashboards':
          result = this.handleDashboardsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'bootstrap':
          result = this.handleBootstrapOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'todo':
        case 'team-tasks':
          result = this.handleTeamTasksOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'transfer-tickets':
          result = this.handleTransferTicketsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'offboarding':
          result = this.handleOffboardingOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'calendar-routes':
          result = this.handleCalendarRoutesOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'salary-structures':
          result = this.handleSalaryStructuresOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'employee-documents':
          result = this.handleEmployeeDocumentsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'training':
          result = this.handleTrainingOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'certifications':
          result = this.handleCertificationsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'analytics':
          result = this.handleAnalyticsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'reports':
          result = this.handleReportsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'permissions':
          result = this.handlePermissionsOperation(collection, operation, effectiveFilter, update, options);
          break;

        case 'payslip-requests':
          result = this.handlePayslipRequestsOperation(collection, operation, effectiveFilter, update, options);
          break;

        default:
          // For unknown collections, try a generic find with the effective filter
          try {
            result = await this.executeOperation(collection, operation, effectiveFilter, update, options);
          } catch (e) {
            return new Response(
              JSON.stringify({ error: 'Collection or operation not supported: ' + collection }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
          }
          break;
      }

      return new Response(JSON.stringify(result), {
        headers: { 'Content-Type': 'application/json' },
        status: 200,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[DurableObject] DB request handler error:', err.message);
      return new Response(
        JSON.stringify({ error: err.message || 'Database operation failed' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }
  },

  // Collection-specific operation handlers

  handleEmployeesOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleUsersOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleLeavesOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handlePayrollOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleDocumentsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleNoticesOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleNotificationsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleDepartmentsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleDesignationsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handlePerformanceOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleProjectsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleDailyReportsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleAuditOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleHelpdeskOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleRequirementsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleSessionsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleDashboardsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleBootstrapOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleTeamTasksOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleTransferTicketsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleOffboardingOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleCalendarRoutesOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleSalaryStructuresOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleEmployeeDocumentsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleTrainingOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleCertificationsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleAnalyticsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handleReportsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handlePermissionsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }

  handlePayslipRequestsOperation(collection, operation, filter, update, options) {
    return this.executeOperation(collection, operation, filter, update, options);
  }
};