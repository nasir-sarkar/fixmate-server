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
