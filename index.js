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
