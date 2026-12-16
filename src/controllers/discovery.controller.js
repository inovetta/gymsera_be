const discoveryService = require('../services/discovery.service');
const inboxService = require('../services/inbox.service');
const { sendSuccess, parsePagination } = require('../utils/response.utils');

// ── GET /discovery/cities ─────────────────────────────────────────────────────
const listCities = async (req, res, next) => {
  try {
    const cities = await discoveryService.listCities();
    return sendSuccess(res, { cities });
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/stats (R-78) ──────────────────────────────────────────────
const platformStats = async (req, res, next) => {
  try {
    return sendSuccess(res, await discoveryService.platformStats());
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/gyms ───────────────────────────────────────────────────────
const listGyms = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 12, 50);
    const {
      cityId,
      areaId,
      genderType,
      audience,
      search,
      featured,
      category,
      priceMin,
      priceMax,
      minRating,
      amenities,
      sortBy,
      lat,
      lng,
    } = req.query;

    const result = await discoveryService.listGyms({
      cityId: cityId ? parseInt(cityId) : null,
      areaId: areaId ? parseInt(areaId) : null,
      genderType: genderType || null,
      audience: audience || null,
      search: search || null,
      featured: featured || null,
      category: category || null,
      priceMin: priceMin ? parseFloat(priceMin) : null,
      priceMax: priceMax ? parseFloat(priceMax) : null,
      minRating: minRating ? parseFloat(minRating) : null,
      amenities: amenities || null,
      sortBy: sortBy || null,
      lat: lat ? parseFloat(lat) : null,
      lng: lng ? parseFloat(lng) : null,
      page,
      limit,
      offset,
    });

    return sendSuccess(res, { branches: result.branches }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/gyms/nearby ────────────────────────────────────────────────
const nearbyGyms = async (req, res, next) => {
  try {
    const { lat, lng, radius = 10, page = 1, limit = 20, audience } = req.query;
    const result = await discoveryService.nearbyGyms({
      lat: parseFloat(lat),
      lng: parseFloat(lng),
      radiusKm: parseFloat(radius),
      page: parseInt(page),
      limit: parseInt(limit),
      audience: audience || null,
    });
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/gyms/map ───────────────────────────────────────────────────
const mapGyms = async (req, res, next) => {
  try {
    const { cityId, audience } = req.query;
    const gyms = await discoveryService.mapGyms({ cityId: cityId || null, audience: audience || null });
    return sendSuccess(res, { branches: gyms });
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/gyms/featured ─────────────────────────────────────────────
const featuredGyms = async (req, res, next) => {
  try {
    const { limit = 12 } = req.query;
    const gyms = await discoveryService.featuredGyms({ limit });
    return sendSuccess(res, { branches: gyms });
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/gyms/top-rated ────────────────────────────────────────────
const topRatedGyms = async (req, res, next) => {
  try {
    const { cityId, limit = 12 } = req.query;
    const gyms = await discoveryService.topRatedGyms({ cityId: cityId || null, limit });
    return sendSuccess(res, { branches: gyms });
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/businesses/:businessId ───────────────────────────────────────────────────
const getBusiness = async (req, res, next) => {
  try {
    const result = await discoveryService.getBusinessPublic(req.params.businessId, req.user?.id || null);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/gyms/:id/payment-details ───────────────────────────────────
// ── GET /discovery/branches/:branchId ─────────────────────────────────────────
const getBranch = async (req, res, next) => {
  try {
    const result = await discoveryService.getBranchDetail(req.params.branchId);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

const getPaymentDetails = async (req, res, next) => {
  try {
    const result = await discoveryService.getPaymentDetails(req.params.businessId);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── GET /discovery/gyms/:id/reviews ──────────────────────────────────────────
const listReviews = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 10, 50);
    const { businessId: id } = req.params;
    const listing = await discoveryService.getGymListingByIdentifier(id);
    // One id, one meaning (contract rule 4): this route takes a business id; a branch's reviews are under /discovery/branches/:branchId/reviews.
    if (!listing || listing.id !== id) return res.status(404).json({ success: false, message: 'Business not found' });
    const branchId = undefined;
    const viewerUserId = req.user ? req.user.sub || req.user.id : null; // NEW-256
    const result = await discoveryService.listReviews(listing.id, branchId, { page, limit, offset, viewerUserId });
    return sendSuccess(res, { reviews: result.reviews }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

// ── POST /discovery/gyms/:id/reviews ─────────────────────────────────────────
const submitReview = async (req, res, next) => {
  try {
    const { branchId, rating, title, body, text } = req.body || {};
    const targetBranchId = branchId || req.params.businessId;
    const review = await discoveryService.submitReview(
      req.user.sub || req.user.id,
      req.params.businessId,
      targetBranchId,
      { rating, title, body: body || text }
    );
    return sendSuccess(res, { review }, 'Review submitted and pending approval', 201);
  } catch (err) {
    next(err);
  }
};

// ── GET /admin/reviews (admin) ────────────────────────────────────────────────
const adminListReviews = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { businessId, status } = req.query;
    const result = await discoveryService.adminListReviews({ businessId, status, page, limit, offset });
    return sendSuccess(res, { reviews: result.reviews }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

// ── POST /admin/reviews/:id/moderate ─────────────────────────────────────────
const moderateReview = async (req, res, next) => {
  try {
    const review = await discoveryService.moderateReview(req.params.id, req.body);
    return sendSuccess(res, { review }, 'Review updated');
  } catch (err) {
    next(err);
  }
};

const submitInquiry = async (req, res, next) => {
  try {
    const result = await inboxService.createTravelerInquiry(
      req.user.sub,
      req.params.branchId,
      req.body.message,
      { clientMessageId: req.body.clientMessageId }
    );
    return sendSuccess(res, result, 'Inquiry submitted successfully', 201);
  } catch (err) {
    next(err);
  }
};

const getBranchReviewsSummary = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const listing = await discoveryService.getGymListingByIdentifier(branchId);
    if (!listing) return res.status(404).json({ success: false, message: 'Gym listing not found' });

    const viewerUserId = req.user ? req.user.sub || req.user.id : null; // NEW-256
    const summary = await discoveryService.getReviewsSummary(listing.id, branchId, { viewerUserId });
    return sendSuccess(res, summary, 'OK');
  } catch (err) {
    next(err);
  }
};

const listBranchReviews = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { sort, filter } = req.query;
    const { branchId } = req.params;

    const listing = await discoveryService.getGymListingByIdentifier(branchId);
    if (!listing) return res.status(404).json({ success: false, message: 'Gym listing not found' });

    const viewerUserId = req.user ? req.user.sub || req.user.id : null; // NEW-256
    const result = await discoveryService.listReviews(listing.id, branchId, { page, limit, offset, sort, filter, viewerUserId });
    return sendSuccess(res, { reviews: result.reviews }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

const submitBranchReview = async (req, res, next) => {
  try {
    const { rating, title, text, body } = req.body || {};
    const { branchId } = req.params;

    const listing = await discoveryService.getGymListingByIdentifier(branchId);
    if (!listing) return res.status(404).json({ success: false, message: 'Gym listing not found' });

    const review = await discoveryService.submitReview(req.user.sub || req.user.id, listing.id, branchId, {
      rating,
      title,
      body: body || text,
    });
    return sendSuccess(res, { review }, 'Review submitted and pending approval', 201);
  } catch (err) {
    next(err);
  }
};

const listOrganizations = async (req, res, next) => {
  try {
    const { featured, page, limit } = req.query;
    const result = await discoveryService.listOrganizations({
      featured: featured === 'true' || featured === true,
      page: parseInt(page || '1'),
      limit: parseInt(limit || '12'),
    });
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

const listOrganizationBranches = async (req, res, next) => {
  try {
    const result = await discoveryService.listOrganizationBranches(req.params.businessId);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

const getTopBusinesses = async (req, res, next) => {
  try {
    const result = await discoveryService.listTopBusinesses();
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listCities,
  platformStats,
  listGyms,
  nearbyGyms,
  mapGyms,
  featuredGyms,
  topRatedGyms,
  getBusiness,
  getBranch,
  getPaymentDetails,
  listReviews,
  submitReview,
  adminListReviews,
  moderateReview,
  submitInquiry,
  getBranchReviewsSummary,
  listBranchReviews,
  submitBranchReview,
  listOrganizations,
  listOrganizationBranches,
  getTopBusinesses,
};
