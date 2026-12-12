import { createRouter } from '../lib/router.js';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import supabase from '../db/supabase.js';
import { authMiddleware, requireRole } from '../middleware/auth.js';
import { ACTIVITIES, CATALOG_VERSION, calculatePoints, getActivityForCertificate } from '../../client/src/utils/points.js';
import { getDateInTimeZone, isValidIsoDate, normalizeAcademicYear } from '../lib/validation.js';

const router = createRouter();
router.use(authMiddleware);

// GET /api/certificates
// - student: own certificates only
// - faculty: all from their department (joined via student)
// - administrators cannot access certificate records; faculty review them
router.get('/', async (req, res) => {
  if (req.user.role === 'student') {
    const { data, error } = await supabase
      .from('certificates')
      .select('*, student:student_id(id, name, email, roll_no, department, class, year, semester, student_type)')
      .eq('student_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }

  if (req.user.role === 'faculty') {
    // Get students in faculty's department first
    if (!req.user.evaluationBatches?.length) return res.json([]);
    const { data: students, error: sErr } = await supabase
      .from('users')
      .select('id')
      .eq('role', 'student')
      .eq('account_status', 'approved')
      .eq('department_id', req.user.departmentId)
      .in('batch_year', req.user.evaluationBatches);
    if (sErr) return res.status(500).json({ error: sErr.message });
    const studentIds = students.map(s => s.id);
    if (studentIds.length === 0) return res.json([]);

    const { data, error } = await supabase
      .from('certificates')
      .select('*, student:student_id(id, name, email, roll_no, department, class, year, semester, student_type)')
      .in('student_id', studentIds)
      .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }

  return res.status(403).json({ error: 'Only faculty advisors can access certificate reviews.' });
});

// Issue a single-object upload capability; no service key is sent to the browser.
router.post('/upload-url', requireRole('student'), async (req, res) => {
  const { mimeType, size } = req.body;
  if (!['application/pdf', 'image/jpeg', 'image/png'].includes(mimeType) || !Number.isInteger(size) || size <= 0 || size > 10 * 1024 * 1024) {
    return res.status(400).json({ error: 'Choose a PDF, JPG, or PNG up to 10 MB.' });
  }
  const ext = mimeType === 'application/pdf' ? 'pdf' : mimeType === 'image/png' ? 'png' : 'jpg';
  const objectPath = `${req.user.id}/${randomUUID()}.${ext}`;
  const { data, error } = await supabase.storage.from('apms-certificates').createSignedUploadUrl(objectPath, { upsert: false });
  if (error) return res.status(400).json({ error: 'Could not prepare the secure upload.' });
  const receipt = jwt.sign({ purpose: 'certificate-upload', userId: req.user.id, objectPath, mimeType, size }, process.env.JWT_SECRET, { expiresIn: '2h' });
  res.json({ signedUrl: data.signedUrl, receipt });
});

// POST /api/certificates — student submits
router.post('/', requireRole('student'), async (req, res) => {
  const { activityId, levelSelected, hours, description, eventName, activityDate, academicYear, fileUrl, fileName, uploadReceipt } = req.body;
  if (!activityId) return res.status(400).json({ error: 'activityId is required' });
  const activity = ACTIVITIES[activityId];
  if (!activity) return res.status(400).json({ error: 'Choose an activity from the current catalog.' });
  if (typeof eventName !== 'string' || !eventName.trim() || eventName.trim().length > 180) return res.status(400).json({ error: 'A valid event or activity name is required.' });
  if (!isValidIsoDate(activityDate)) return res.status(400).json({ error: 'A valid activity date is required.' });
  if (activityDate > getDateInTimeZone()) return res.status(400).json({ error: 'Activity records must be for a completed activity.' });
  const normalizedAcademicYear = normalizeAcademicYear(academicYear);
  if (!normalizedAcademicYear) {
    return res.status(400).json({ error: 'Enter a valid academic year, such as 2025-26.' });
  }
  if (description !== undefined && (typeof description !== 'string' || description.length > 2000)) return res.status(400).json({ error: 'Activity details must be 2,000 characters or fewer.' });
  if (fileName !== undefined && fileName !== null && (typeof fileName !== 'string' || fileName.length > 255)) return res.status(400).json({ error: 'The uploaded file name must be 255 characters or fewer.' });
  if (!fileUrl && !uploadReceipt) return res.status(400).json({ error: 'A certificate document is required.' });
  if (activity.type === 'hours' && (!Number.isInteger(Number(hours)) || Number(hours) <= 0)) return res.status(400).json({ error: 'Enter the completed course duration in whole hours.' });
  if ((activity.type === 'level' || activity.type === 'choice') && !activity.levels.some(level => level.label === levelSelected)) return res.status(400).json({ error: 'Choose a valid points option for this activity.' });
  const submittedPoints = calculatePoints(activityId, levelSelected, hours);

  let objectPath = null;
  let fileMimeType = null;
  let fileSizeBytes = null;
  if (uploadReceipt) {
    let receipt;
    try { receipt = jwt.verify(uploadReceipt, process.env.JWT_SECRET); }
    catch { return res.status(400).json({ error: 'Upload expired. Upload the document again.' }); }
    if (receipt.purpose !== 'certificate-upload' || receipt.userId !== req.user.id) return res.status(403).json({ error: 'Invalid upload ownership.' });
    const { data: info, error: infoError } = await supabase.storage.from('apms-certificates').info(receipt.objectPath);
    if (infoError || !info) return res.status(400).json({ error: 'Document upload is incomplete. Try again.' });
    const metadata = info.metadata || {};
    // Current Storage SDKs return size/contentType at the top level. Older
    // responses expose them under metadata, so accept both response shapes.
    const storedSize = Number(info.size ?? metadata.size ?? metadata.contentLength ?? metadata.content_length);
    const storedMimeType = String(info.contentType ?? info.content_type ?? metadata.mimetype ?? metadata.mimeType ?? metadata.contentType ?? metadata.content_type ?? '')
      .split(';', 1)[0].trim().toLowerCase();
    if (storedSize !== receipt.size || storedMimeType !== String(receipt.mimeType).toLowerCase()) {
      return res.status(400).json({ error: 'Uploaded document does not match the declared file.' });
    }
    objectPath = receipt.objectPath;
    fileMimeType = receipt.mimeType;
    fileSizeBytes = receipt.size;
  } else if (fileUrl) {
    const match = /^data:(application\/pdf|image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(fileUrl);
    if (!match) return res.status(400).json({ error: 'Upload a PDF, JPG, or PNG certificate.' });
    fileMimeType = match[1];
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) return res.status(413).json({ error: 'Certificate files must be 10 MB or smaller.' });
    const extension = fileMimeType === 'application/pdf' ? 'pdf' : fileMimeType === 'image/png' ? 'png' : 'jpg';
    objectPath = `${req.user.id}/${randomUUID()}.${extension}`;
    const { error: uploadError } = await supabase.storage.from('apms-certificates')
      .upload(objectPath, bytes, { contentType: fileMimeType, upsert: false });
    if (uploadError) return res.status(400).json({ error: `Certificate upload failed: ${uploadError.message}` });
    fileSizeBytes = bytes.length;
  }

  const { data, error } = await supabase
    .from('certificates')
    .insert({
      student_id: req.user.id,
      activity_id: activityId,
      catalog_version: CATALOG_VERSION,
      activity_snapshot: activity,
      status: 'pending',
      level_selected: levelSelected,
      hours: activity.type === 'hours' ? Number(hours) : null,
      description,
      event_name: String(eventName).trim(),
      activity_date: activityDate,
      academic_year: normalizedAcademicYear,
      points_awarded: submittedPoints,
      file_url: objectPath,
      file_name: fileName || null,
      file_mime_type: fileMimeType,
      file_size_bytes: fileSizeBytes,
    })
    .select('*, student:student_id(id, name, email, roll_no, department, class, year, semester, student_type)')
    .single();

  if (error) {
    if (objectPath && !uploadReceipt) await supabase.storage.from('apms-certificates').remove([objectPath]);
    return res.status(400).json({ error: error.message });
  }
  res.status(201).json(data);
});

// Correction access uses current department/batch ownership on every request.
async function correctionRecord(req, res) {
  const { data: cert, error } = await supabase.from('certificates')
    .select('*, student:student_id(id, department_id, account_status, batch_year)')
    .eq('id', req.params.id).maybeSingle();
  if (error) { res.status(503).json({ error: 'Could not load the certificate.' }); return null; }
  if (!cert) { res.status(404).json({ error: 'Certificate not found.' }); return null; }
  const allowed = req.user.role === 'student' ? cert.student_id === req.user.id :
    req.user.role === 'faculty' && cert.student?.account_status === 'approved'
    && cert.student?.department_id === req.user.departmentId
    && req.user.evaluationBatches?.includes(cert.student?.batch_year);
  if (!allowed) { res.status(403).json({ error: 'Only the student and their assigned faculty advisor can access this certificate.' }); return null; }
  return cert;
}

router.get('/:id/history', async (req, res) => {
  if (!await correctionRecord(req, res)) return;
  const { data, error } = await supabase.from('certificate_review_events')
    .select('id, old_status, new_status, old_points, new_points, notes, created_at, old_record, new_record')
    .eq('certificate_id', req.params.id).order('created_at', { ascending: true });
  if (error) return res.status(503).json({ error: 'Could not load review history.' });
  res.json(data);
});

router.patch('/:id/reopen', requireRole('faculty'), async (req, res) => {
  const cert = await correctionRecord(req, res);
  if (!cert) return;
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 2000) return res.status(400).json({ error: 'Enter a correction reason (up to 2,000 characters).' });
  if (!['approved', 'rejected'].includes(cert.status) || cert.correction_requested) return res.status(409).json({ error: 'This certificate is already awaiting review or correction.' });
  const { data, error } = await supabase.from('certificates').update({
    status: 'rejected', points_awarded: 0, correction_requested: true,
    correction_actor_id: req.user.id, reviewed_by: req.user.id, notes: reason,
  }).eq('id', cert.id).eq('status', cert.status).eq('correction_requested', false)
    .eq('reviewed_at', cert.reviewed_at).select('id, status, correction_requested').maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (!data) return res.status(409).json({ error: 'The certificate changed. Refresh and try again.' });
  res.json(data);
});

router.patch('/:id/correct', requireRole('student'), async (req, res) => {
  const cert = await correctionRecord(req, res);
  if (!cert) return;
  if (!cert.correction_requested) return res.status(409).json({ error: 'This certificate is not open for correction.' });
  const { activityId, levelSelected, hours } = req.body;
  const activity = ACTIVITIES[activityId];
  if (!activity) return res.status(400).json({ error: 'Choose a valid activity.' });
  if (['level','choice'].includes(activity.type) && !activity.levels.some(level => level.label === levelSelected)) return res.status(400).json({ error: 'Choose a valid points option.' });
  if (activity.type === 'hours' && (!Number.isInteger(Number(hours)) || Number(hours) <= 0)) return res.status(400).json({ error: 'Enter the course duration in whole hours.' });
  const { data, error } = await supabase.from('certificates').update({
    activity_id: activityId, activity_snapshot: activity, catalog_version: CATALOG_VERSION,
    level_selected: ['level','choice'].includes(activity.type) ? levelSelected : null,
    hours: activity.type === 'hours' ? Number(hours) : null,
    status: 'pending', correction_requested: false, correction_actor_id: req.user.id,
    reviewed_by: null, reviewed_at: null,
    notes: 'Category corrected and resubmitted for faculty review.',
    points_awarded: calculatePoints(activityId, levelSelected, hours),
  }).eq('id', cert.id).eq('correction_requested', true).eq('status', cert.status)
    .select('id, status, correction_requested').maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (!data) return res.status(409).json({ error: 'The certificate changed. Refresh and try again.' });
  res.json(data);
});

// GET /api/certificates/:id/file-url — private, short-lived file access.
router.get('/:id/file-url', async (req, res) => {
  const { data: cert, error } = await supabase.from('certificates')
    .select('id, student_id, file_url, file_mime_type, file_name, student:student_id(department_id, account_status, batch_year)')
    .eq('id', req.params.id).maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!cert || !cert.file_url) return res.status(404).json({ error: 'Certificate file not found.' });
  if (req.user.role === 'student' && cert.student_id !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
  if (req.user.role === 'faculty' && (cert.student?.department_id !== req.user.departmentId || cert.student?.account_status !== 'approved' || !req.user.evaluationBatches?.includes(cert.student?.batch_year))) return res.status(403).json({ error: 'You can only access files from approved students in your assigned batches.' });
  if (!['student', 'faculty'].includes(req.user.role)) return res.status(403).json({ error: 'Only the student and their department faculty advisor can access this document.' });
  const { data: signed, error: signError } = await supabase.storage.from('apms-certificates')
    .createSignedUrl(cert.file_url, 60);
  if (signError) return res.status(500).json({ error: signError.message });
  res.json({ url: signed.signedUrl, mimeType: cert.file_mime_type, fileName: cert.file_name });
});

// PUT /api/certificates/:id — faculty advisors review certificates
router.put('/:id', requireRole('faculty'), async (req, res) => {
  const { status, pointsAwarded, notes } = req.body;
  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'status must be "approved" or "rejected"' });
  }

  const { data: current, error: currentError } = await supabase.from('certificates')
    .select('id, student_id, status, points_awarded, activity_id, activity_snapshot, catalog_version, student:student_id(department_id, account_status, batch_year)')
    .eq('id', req.params.id).maybeSingle();
  if (currentError) return res.status(500).json({ error: currentError.message });
  if (!current) return res.status(404).json({ error: 'Certificate not found.' });
  if (current.status !== 'pending') return res.status(409).json({ error: 'This submission has already been reviewed.' });
  if (req.user.role === 'faculty' && (current.student?.department_id !== req.user.departmentId || current.student?.account_status !== 'approved' || !req.user.evaluationBatches?.includes(current.student?.batch_year))) {
    return res.status(403).json({ error: 'You can only review submissions from your assigned batches.' });
  }
  if (status === 'rejected' && !String(notes || '').trim()) return res.status(400).json({ error: 'Explain why the submission is being rejected.' });
  const awarded = status === 'rejected' ? 0 : Number(pointsAwarded);
  const activity = getActivityForCertificate(current);
  if (!activity || !Number.isInteger(awarded) || awarded < 0 || awarded > activity.maxPoints) {
    return res.status(400).json({ error: `Points must be a whole number between 0 and this activity's ${activity?.maxPoints ?? 0}-point maximum.` });
  }
  if (awarded !== Number(current.points_awarded ?? 0) && !String(notes || '').trim()) {
    return res.status(400).json({ error: 'Add a note explaining any adjustment to the catalog-calculated points.' });
  }
  const { data, error } = await supabase
    .from('certificates')
    .update({
      status,
      points_awarded: awarded,
      notes,
      reviewed_at: new Date().toISOString(),
      reviewed_by: req.user.id,
    })
    .eq('id', req.params.id).eq('status', 'pending')
    .select('*, student:student_id(id, name, email, roll_no, department, class, year, semester, student_type)')
    .maybeSingle();

  if (error) return res.status(400).json({ error: error.message });
  if (!data) return res.status(409).json({ error: 'This submission has already been reviewed.' });
  res.json(data);
});

// DELETE /api/certificates/:id — student can delete own pending cert
router.delete('/:id', async (req, res) => {
  // Fetch cert first to check ownership
  const { data: cert, error: fetchErr } = await supabase
    .from('certificates').select('student_id, status, file_url').eq('id', req.params.id).single();
  if (fetchErr) return res.status(404).json({ error: 'Certificate not found' });

  if (req.user.role === 'student') {
    if (cert.student_id !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    if (cert.status !== 'pending') return res.status(400).json({ error: 'Can only delete pending certificates' });
  } else return res.status(403).json({ error: 'Only students can remove their own pending submissions.' });

  if (cert.status !== 'pending') return res.status(409).json({ error: 'Reviewed evidence is retained for the audit trail.' });
  const { data: removed, error } = await supabase.from('certificates').delete().eq('id', req.params.id).eq('status', 'pending').select('id').maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (!removed) return res.status(409).json({ error: 'This submission was reviewed while you were deleting it. Refresh to see its status.' });
  if (cert.file_url) await supabase.storage.from('apms-certificates').remove([cert.file_url]);
  res.json({ success: true });
});

export default router;

