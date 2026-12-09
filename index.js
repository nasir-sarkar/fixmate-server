import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';
import Stripe from 'stripe';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const app = express();
const port = process.env.PORT || 5000;

const CATEGORIES = ['Smartphone', 'Laptop & PC', 'AC', 'Refrigerator', 'TV', 'Washing Machine', 'Electrical'];
const SERVICE_MODES = ['Home Visit', 'Shop Drop-off'];
const ASSIGNABLE_ROLES = ['customer', 'technician', 'admin'];
const ACTIVE_STATUSES = ['requested', 'accepted', 'in-progress'];
const STATUS_TRANSITIONS = {
    requested: ['accepted', 'rejected'],
    accepted: ['in-progress'],
    'in-progress': ['completed'],
};

const clientUrls = (process.env.CLIENT_URL || 'http://localhost:3000')
    .split(',')
    .map((url) => url.trim().replace(/\/$/, ''))
    .filter(Boolean);
const primaryClientUrl = clientUrls[0];
const jwks = createRemoteJWKSet(new URL(`${primaryClientUrl}/api/auth/jwks`));

app.use(cors({
    origin: (origin, callback) => {
        if (!origin || clientUrls.includes(origin)) {
            callback(null, true);
            return;
        }
        callback(null, false);
    },
    credentials: true,
}));

const client = new MongoClient(process.env.MONGODB_URI);

export async function connectToMongoDB() {
    try {
        await client.connect();
        console.log('You successfully connected to MongoDB!');
        return client;
    } catch (err) {
        console.dir(err);
    }
}

const connectedClient = await connectToMongoDB();
const database = connectedClient.db('fixmatedb');
const users = database.collection('user');
const services = database.collection('services');
const bookings = database.collection('bookings');
const payments = database.collection('payments');

try {
    await payments.createIndex({ stripeSessionId: 1 }, { unique: true });
    await payments.createIndex({ bookingId: 1 }, { unique: true });
    await services.createIndex({ approvalStatus: 1, isAvailable: 1, createdAt: -1 });
    await bookings.createIndex({ customerEmail: 1, serviceId: 1, status: 1 });
    await bookings.createIndex({ technicianEmail: 1, status: 1 });
} catch (err) {
    console.dir(err);
}

const isValidId = (id) => typeof id === 'string' && ObjectId.isValid(id) && String(new ObjectId(id)) === id;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const cleanText = (value) => (typeof value === 'string' ? value.trim() : '');

const startOfToday = () => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return today;
};

const getPaymentIntentId = (session) => {
    if (!session.payment_intent) {
        return session.id;
    }
    return typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent.id;
};

const savePayment = async (session) => {
    if (session.status !== 'complete' || session.payment_status !== 'paid') {
        return { saved: false, payment: null };
    }

    const existingBySession = await payments.findOne({ stripeSessionId: session.id });
    if (existingBySession) {
        return { saved: false, payment: existingBySession };
    }

    const bookingId = session.metadata?.bookingId;
    if (!isValidId(bookingId)) {
        return { saved: false, payment: null };
    }

    const booking = await bookings.findOne({ _id: new ObjectId(bookingId) });
    if (!booking) {
        return { saved: false, payment: null };
    }

    const existingByBooking = await payments.findOne({ bookingId });
    if (existingByBooking) {
        return { saved: false, payment: existingByBooking };
    }

    const payment = {
        bookingId,
        serviceTitle: booking.serviceTitle,
        customerName: booking.customerName,
        customerEmail: booking.customerEmail,
        technicianName: booking.technicianName,
        technicianEmail: booking.technicianEmail,
        amount: booking.finalAmount,
        currency: 'usd',
        transactionId: getPaymentIntentId(session),
        stripeSessionId: session.id,
        paymentStatus: 'paid',
        paidAt: new Date(),
    };

    try {
        const result = await payments.insertOne(payment);
        payment._id = result.insertedId;
    } catch (err) {
        if (err.code === 11000) {
            const duplicate = await payments.findOne({
                $or: [{ stripeSessionId: session.id }, { bookingId }],
            });
            return { saved: false, payment: duplicate };
        }
        throw err;
    }

    await bookings.updateOne(
        { _id: booking._id },
        {
            $set: { paymentStatus: 'paid' },
            $push: { statusHistory: { status: 'paid', changedAt: new Date() } },
        }
    );

    return { saved: true, payment };
};

app.get('/', (req, res) => {
    res.send('fixmate is running');
});

app.post('/api/payments/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const signature = req.headers['stripe-signature'];
    let event;

    try {
        event = stripe.webhooks.constructEvent(req.body, signature, process.env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        res.status(400).send({ message: `Webhook error: ${err.message}` });
        return;
    }

    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
        await savePayment(event.data.object);
    }

    res.send({ received: true });
});

app.use(express.json());

const verifyToken = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
        res.status(401).send({ message: 'Unauthorized' });
        return;
    }
    const token = authHeader.split(' ')[1];
    if (!token) {
        res.status(401).send({ message: 'Unauthorized' });
        return;
    }

    let userId;
    try {
        const { payload } = await jwtVerify(token, jwks);
        userId = String(payload.sub);
    } catch (err) {
        res.status(401).send({ message: 'Unauthorized' });
        return;
    }

    if (!isValidId(userId)) {
        res.status(401).send({ message: 'Unauthorized' });
        return;
    }

    const user = await users.findOne({ _id: new ObjectId(userId) });
    if (!user) {
        res.status(401).send({ message: 'Unauthorized' });
        return;
    }

    req.user = user;
    next();
};

const verifyCustomer = async (req, res, next) => {
    if (req.user.role !== 'customer') {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }
    next();
};

const verifyTechnician = async (req, res, next) => {
    if (req.user.role !== 'technician') {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }
    next();
};

const verifyAdmin = async (req, res, next) => {
    if (req.user.role !== 'admin') {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }
    next();
};

const validateServiceInput = (body) => {
    const title = cleanText(body.title);
    const category = cleanText(body.category);
    const description = cleanText(body.description);
    const image = cleanText(body.image);
    const basePrice = Number(body.basePrice);
    const estimatedDuration = cleanText(body.estimatedDuration);
    const serviceMode = cleanText(body.serviceMode);
    const serviceArea = cleanText(body.serviceArea);

    if (title.length < 3) {
        return { error: 'Title must be at least 3 characters' };
    }
    if (!CATEGORIES.includes(category)) {
        return { error: 'Please choose a valid category' };
    }
    if (description.length < 10) {
        return { error: 'Description must be at least 10 characters' };
    }
    if (!image) {
        return { error: 'Service image is required' };
    }
    if (!Number.isFinite(basePrice) || basePrice <= 0) {
        return { error: 'Base price must be a positive number' };
    }
    if (!estimatedDuration) {
        return { error: 'Estimated duration is required' };
    }
    if (!SERVICE_MODES.includes(serviceMode)) {
        return { error: 'Please choose a valid service mode' };
    }
    if (!serviceArea) {
        return { error: 'Service area is required' };
    }

    return {
        data: { title, category, description, image, basePrice, estimatedDuration, serviceMode, serviceArea },
    };
};

const countByStatus = async (query) => {
    const rows = await bookings.aggregate([
        { $match: query },
        { $group: { _id: '$status', count: { $sum: 1 } } },
    ]).toArray();
    const result = { requested: 0, accepted: 0, 'in-progress': 0, completed: 0, rejected: 0, cancelled: 0 };
    rows.forEach((row) => {
        result[row._id] = row.count;
    });
    return result;
};

app.get('/api/services', async (req, res) => {
    const query = { approvalStatus: 'approved', isAvailable: true };

    const search = cleanText(req.query.search);
    if (search) {
        const pattern = { $regex: escapeRegex(search), $options: 'i' };
        query.$or = [{ title: pattern }, { category: pattern }];
    }
    if (CATEGORIES.includes(req.query.category)) {
        query.category = req.query.category;
    }
    if (SERVICE_MODES.includes(req.query.serviceMode)) {
        query.serviceMode = req.query.serviceMode;
    }

    const sortOptions = {
        'price-asc': { basePrice: 1, createdAt: -1 },
        'price-desc': { basePrice: -1, createdAt: -1 },
        newest: { createdAt: -1 },
    };
    const sort = sortOptions[req.query.sort] || sortOptions.newest;

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 12, 1), 48);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const total = await services.countDocuments(query);
    const totalPages = Math.max(Math.ceil(total / limit), 1);
    const result = await services
        .find(query)
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray();

    res.send({ services: result, total, page, limit, totalPages });
});

app.get('/api/services/my', verifyToken, verifyTechnician, async (req, res) => {
    const result = await services
        .find({ technicianEmail: req.user.email })
        .sort({ createdAt: -1 })
        .toArray();
    res.send(result);
});

app.get('/api/services/:id', async (req, res) => {
    const id = req.params.id;
    if (!isValidId(id)) {
        res.status(404).send({ message: 'Service not found' });
        return;
    }
    const service = await services.findOne({ _id: new ObjectId(id), approvalStatus: 'approved', isAvailable: true });
    if (!service) {
        res.status(404).send({ message: 'Service not found' });
        return;
    }
    const technician = await users.findOne(
        { email: service.technicianEmail },
        { projection: { name: 1, image: 1, area: 1, bio: 1, email: 1 } }
    );
    res.send({ ...service, technician });
});

app.post('/api/services', verifyToken, verifyTechnician, async (req, res) => {
    const { error, data } = validateServiceInput(req.body);
    if (error) {
        res.status(400).send({ message: error });
        return;
    }
    const service = {
        ...data,
        technicianName: req.user.name,
        technicianEmail: req.user.email,
        approvalStatus: 'pending',
        isAvailable: true,
        createdAt: new Date(),
    };
    const result = await services.insertOne(service);
    res.status(201).send(result);
});

app.patch('/api/services/:id', verifyToken, verifyTechnician, async (req, res) => {
    const id = req.params.id;
    if (!isValidId(id)) {
        res.status(404).send({ message: 'Service not found' });
        return;
    }
    const service = await services.findOne({ _id: new ObjectId(id) });
    if (!service) {
        res.status(404).send({ message: 'Service not found' });
        return;
    }
    if (service.technicianEmail !== req.user.email) {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }

    if (typeof req.body.isAvailable === 'boolean' && Object.keys(req.body).length === 1) {
        const result = await services.updateOne(
            { _id: service._id },
            { $set: { isAvailable: req.body.isAvailable } }
        );
        res.send(result);
        return;
    }

    const { error, data } = validateServiceInput(req.body);
    if (error) {
        res.status(400).send({ message: error });
        return;
    }
    const result = await services.updateOne(
        { _id: service._id },
        { $set: { ...data, approvalStatus: 'pending' } }
    );
    res.send(result);
});

app.delete('/api/services/:id', verifyToken, verifyTechnician, async (req, res) => {
    const id = req.params.id;
    if (!isValidId(id)) {
        res.status(404).send({ message: 'Service not found' });
        return;
    }
    const service = await services.findOne({ _id: new ObjectId(id) });
    if (!service) {
        res.status(404).send({ message: 'Service not found' });
        return;
    }
    if (service.technicianEmail !== req.user.email) {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }
    const result = await services.deleteOne({ _id: service._id });
    res.send(result);
});

app.post('/api/bookings', verifyToken, verifyCustomer, async (req, res) => {
    const { serviceId } = req.body;
    const customerPhone = cleanText(req.body.customerPhone);
    const address = cleanText(req.body.address);
    const problemDescription = cleanText(req.body.problemDescription);
    const preferredDate = new Date(req.body.preferredDate);

    if (!isValidId(serviceId)) {
        res.status(400).send({ message: 'Invalid service' });
        return;
    }
    if (customerPhone.length < 6) {
        res.status(400).send({ message: 'A valid phone number is required' });
        return;
    }
    if (address.length < 5) {
        res.status(400).send({ message: 'Address is required' });
        return;
    }
    if (Number.isNaN(preferredDate.getTime()) || preferredDate < startOfToday()) {
        res.status(400).send({ message: 'Preferred date must be today or a future date' });
        return;
    }
    if (problemDescription.length < 20) {
        res.status(400).send({ message: 'Problem description must be at least 20 characters' });
        return;
    }

    const service = await services.findOne({ _id: new ObjectId(serviceId), approvalStatus: 'approved', isAvailable: true });
    if (!service) {
        res.status(404).send({ message: 'Service not found' });
        return;
    }
    if (service.technicianEmail === req.user.email) {
        res.status(403).send({ message: 'You cannot request your own service' });
        return;
    }

    const activeBooking = await bookings.findOne({
        serviceId,
        customerEmail: req.user.email,
        status: { $in: ACTIVE_STATUSES },
    });
    if (activeBooking) {
        res.status(409).send({ message: 'You already have an active request for this service' });
        return;
    }

    const now = new Date();
    const booking = {
        serviceId,
        serviceTitle: service.title,
        serviceImage: service.image,
        category: service.category,
        basePrice: service.basePrice,
        technicianName: service.technicianName,
        technicianEmail: service.technicianEmail,
        customerName: req.user.name,
        customerEmail: req.user.email,
        customerPhone,
        address,
        preferredDate,
        problemDescription,
        status: 'requested',
        finalAmount: service.basePrice,
        paymentStatus: 'unpaid',
        statusHistory: [{ status: 'requested', changedAt: now }],
        createdAt: now,
    };
    const result = await bookings.insertOne(booking);
    res.status(201).send(result);
});

app.get('/api/bookings/my', verifyToken, verifyCustomer, async (req, res) => {
    const result = await bookings
        .find({ customerEmail: req.user.email })
        .sort({ createdAt: -1 })
        .toArray();
    res.send(result);
});

app.get('/api/bookings/technician', verifyToken, verifyTechnician, async (req, res) => {
    const query = { technicianEmail: req.user.email };
    if (req.query.status) {
        query.status = req.query.status;
    }
    const result = await bookings.find(query).sort({ createdAt: -1 }).toArray();
    res.send(result);
});

app.patch('/api/bookings/:id/cancel', verifyToken, verifyCustomer, async (req, res) => {
    const id = req.params.id;
    if (!isValidId(id)) {
        res.status(404).send({ message: 'Booking not found' });
        return;
    }
    const booking = await bookings.findOne({ _id: new ObjectId(id) });
    if (!booking) {
        res.status(404).send({ message: 'Booking not found' });
        return;
    }
    if (booking.customerEmail !== req.user.email) {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }
    if (booking.status !== 'requested') {
        res.status(400).send({ message: 'Only a requested booking can be cancelled' });
        return;
    }
    const result = await bookings.updateOne(
        { _id: booking._id, status: 'requested' },
        {
            $set: { status: 'cancelled' },
            $push: { statusHistory: { status: 'cancelled', changedAt: new Date() } },
        }
    );
    res.send(result);
});

app.patch('/api/bookings/:id/status', verifyToken, verifyTechnician, async (req, res) => {
    const id = req.params.id;
    const nextStatus = req.body.status;
    if (!isValidId(id)) {
        res.status(404).send({ message: 'Booking not found' });
        return;
    }
    const booking = await bookings.findOne({ _id: new ObjectId(id) });
    if (!booking) {
        res.status(404).send({ message: 'Booking not found' });
        return;
    }
    if (booking.technicianEmail !== req.user.email) {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }

    const allowed = STATUS_TRANSITIONS[booking.status] || [];
    if (!allowed.includes(nextStatus)) {
        res.status(400).send({ message: `Cannot change status from ${booking.status} to ${nextStatus}` });
        return;
    }

    const updates = { status: nextStatus };
    if (nextStatus === 'completed') {
        const finalAmount = Number(req.body.finalAmount);
        if (!Number.isFinite(finalAmount) || finalAmount <= 0) {
            res.status(400).send({ message: 'Final amount must be a number greater than 0' });
            return;
        }
        updates.finalAmount = finalAmount;
    }

    const result = await bookings.updateOne(
        { _id: booking._id, status: booking.status },
        {
            $set: updates,
            $push: { statusHistory: { status: nextStatus, changedAt: new Date() } },
        }
    );
    res.send(result);
});

app.post('/api/payments/create-checkout-session', verifyToken, verifyCustomer, async (req, res) => {
    const { bookingId } = req.body;
    if (!isValidId(bookingId)) {
        res.status(400).send({ message: 'Invalid booking' });
        return;
    }
    const booking = await bookings.findOne({ _id: new ObjectId(bookingId) });
    if (!booking) {
        res.status(404).send({ message: 'Booking not found' });
        return;
    }
    if (booking.customerEmail !== req.user.email) {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }
    if (booking.status !== 'completed' || booking.paymentStatus !== 'unpaid') {
        res.status(400).send({ message: 'Only a completed and unpaid booking can be paid' });
        return;
    }

    const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: req.user.email,
        line_items: [
            {
                price_data: {
                    currency: 'usd',
                    product_data: {
                        name: booking.serviceTitle,
                        description: `Repair by ${booking.technicianName}`,
                    },
                    unit_amount: Math.round(booking.finalAmount * 100),
                },
                quantity: 1,
            },
        ],
        metadata: {
            bookingId: String(booking._id),
            customerEmail: req.user.email,
        },
        success_url: `${primaryClientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${primaryClientUrl}/payment/cancel`,
    });

    res.send({ url: session.url });
});

app.get('/api/payments/verify', verifyToken, verifyCustomer, async (req, res) => {
    const sessionId = cleanText(req.query.session_id);
    if (!sessionId) {
        res.status(400).send({ success: false, message: 'Session ID is required' });
        return;
    }

    let session;
    try {
        session = await stripe.checkout.sessions.retrieve(sessionId);
    } catch (err) {
        res.status(404).send({ success: false, message: 'Payment session not found' });
        return;
    }

    if (session.metadata?.customerEmail !== req.user.email) {
        res.status(403).send({ message: 'Forbidden' });
        return;
    }
    if (session.status !== 'complete' || session.payment_status !== 'paid') {
        res.status(400).send({ success: false, message: 'Payment is not completed' });
        return;
    }

    const { payment } = await savePayment(session);
    if (!payment) {
        res.status(400).send({ success: false, message: 'Payment verification failed' });
        return;
    }
    res.send({ success: true, payment });
});

app.get('/api/payments/my', verifyToken, verifyCustomer, async (req, res) => {
    const result = await payments
        .find({ customerEmail: req.user.email })
        .sort({ paidAt: -1 })
        .toArray();
    res.send(result);
});

app.patch('/api/users/profile', verifyToken, async (req, res) => {
    const name = cleanText(req.body.name);
    if (name.length < 2) {
        res.status(400).send({ message: 'Name must be at least 2 characters' });
        return;
    }
    const updates = {
        name,
        phone: cleanText(req.body.phone),
        area: cleanText(req.body.area),
        bio: cleanText(req.body.bio),
        updatedAt: new Date(),
    };
    if (typeof req.body.image === 'string' && req.body.image.trim()) {
        updates.image = req.body.image.trim();
    }
    const result = await users.updateOne({ _id: req.user._id }, { $set: updates });
    res.send(result);
});

app.get('/api/admin/users', verifyToken, verifyAdmin, async (req, res) => {
    const result = await users.find({}).sort({ createdAt: -1 }).toArray();
    res.send(result);
});

app.patch('/api/admin/users/:id/role', verifyToken, verifyAdmin, async (req, res) => {
    const id = req.params.id;
    const role = req.body.role;
    if (!isValidId(id)) {
        res.status(404).send({ message: 'User not found' });
        return;
    }
    if (!ASSIGNABLE_ROLES.includes(role)) {
        res.status(400).send({ message: 'Invalid role' });
        return;
    }
    if (String(req.user._id) === id) {
        res.status(400).send({ message: 'You cannot change your own role' });
        return;
    }
    const result = await users.updateOne({ _id: new ObjectId(id) }, { $set: { role } });
    res.send(result);
});

app.get('/api/admin/services', verifyToken, verifyAdmin, async (req, res) => {
    const query = {};
    if (['pending', 'approved', 'rejected'].includes(req.query.approvalStatus)) {
        query.approvalStatus = req.query.approvalStatus;
    }
    const result = await services.find(query).sort({ createdAt: -1 }).toArray();
    res.send(result);
});

app.patch('/api/admin/services/:id/approval', verifyToken, verifyAdmin, async (req, res) => {
    const id = req.params.id;
    const approvalStatus = req.body.approvalStatus;
    if (!isValidId(id)) {
        res.status(404).send({ message: 'Service not found' });
        return;
    }
    if (!['approved', 'rejected'].includes(approvalStatus)) {
        res.status(400).send({ message: 'Invalid approval status' });
        return;
    }
    const result = await services.updateOne({ _id: new ObjectId(id) }, { $set: { approvalStatus } });
    res.send(result);
});

app.get('/api/admin/bookings', verifyToken, verifyAdmin, async (req, res) => {
    const query = {};
    if (req.query.status) {
        query.status = req.query.status;
    }
    const result = await bookings.find(query).sort({ createdAt: -1 }).toArray();
    res.send(result);
});

app.get('/api/admin/payments', verifyToken, verifyAdmin, async (req, res) => {
    const result = await payments.find({}).sort({ paidAt: -1 }).toArray();
    const totalRevenue = result.reduce((sum, payment) => sum + payment.amount, 0);
    res.send({ payments: result, totalRevenue });
});

app.get('/api/stats/customer', verifyToken, verifyCustomer, async (req, res) => {
    const query = { customerEmail: req.user.email };
    const byStatus = await countByStatus(query);
    const spent = await payments.aggregate([
        { $match: { customerEmail: req.user.email } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
    ]).toArray();
    const totalRequests = Object.values(byStatus).reduce((sum, count) => sum + count, 0);
    res.send({
        totalRequests,
        activeJobs: byStatus.requested + byStatus.accepted + byStatus['in-progress'],
        completedJobs: byStatus.completed,
        totalSpent: spent[0]?.total || 0,
        byStatus,
    });
});

app.get('/api/stats/technician', verifyToken, verifyTechnician, async (req, res) => {
    const email = req.user.email;
    const byStatus = await countByStatus({ technicianEmail: email });
    const totalServices = await services.countDocuments({ technicianEmail: email });
    const approvedServices = await services.countDocuments({ technicianEmail: email, approvalStatus: 'approved' });
    const earned = await payments.aggregate([
        { $match: { technicianEmail: email } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
    ]).toArray();
    const byCategory = await services.aggregate([
        { $match: { technicianEmail: email } },
        { $group: { _id: '$category', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
    ]).toArray();
    res.send({
        totalServices,
        approvedServices,
        pendingRequests: byStatus.requested,
        totalEarnings: earned[0]?.total || 0,
        byStatus,
        byCategory: byCategory.map((row) => ({ label: row._id, value: row.count })),
    });
});

app.get('/api/stats/admin', verifyToken, verifyAdmin, async (req, res) => {
    const totalUsers = await users.countDocuments({});
    const totalTechnicians = await users.countDocuments({ role: 'technician' });
    const totalCustomers = await users.countDocuments({ role: 'customer' });
    const totalAdmins = await users.countDocuments({ role: 'admin' });
    const pendingServices = await services.countDocuments({ approvalStatus: 'pending' });
    const byStatus = await countByStatus({});
    const revenue = await payments.aggregate([
        { $group: { _id: null, total: { $sum: '$amount' } } },
    ]).toArray();

    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
    sixMonthsAgo.setDate(1);
    sixMonthsAgo.setHours(0, 0, 0, 0);
    const monthly = await payments.aggregate([
        { $match: { paidAt: { $gte: sixMonthsAgo } } },
        {
            $group: {
                _id: { year: { $year: '$paidAt' }, month: { $month: '$paidAt' } },
                total: { $sum: '$amount' },
            },
        },
    ]).toArray();

    const revenueByMonth = [];
    for (let offset = 0; offset < 6; offset++) {
        const date = new Date(sixMonthsAgo);
        date.setMonth(sixMonthsAgo.getMonth() + offset);
        const match = monthly.find(
            (row) => row._id.year === date.getFullYear() && row._id.month === date.getMonth() + 1
        );
        revenueByMonth.push({
            label: date.toLocaleString('en-US', { month: 'short' }),
            value: match ? match.total : 0,
        });
    }

    res.send({
        totalUsers,
        totalTechnicians,
        pendingServices,
        totalRevenue: revenue[0]?.total || 0,
        byStatus,
        usersByRole: [
            { label: 'Customers', value: totalCustomers },
            { label: 'Technicians', value: totalTechnicians },
            { label: 'Admins', value: totalAdmins },
        ],
        revenueByMonth,
    });
});

app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).send({ message: 'Internal server error' });
});

app.listen(port, () => {
    console.log(`fixmate is running on port ${port}`);
});

export default app;
