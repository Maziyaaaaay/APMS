import React, { useState } from 'react';
import { ACTIVITIES, calculatePoints } from '../utils/points';
import { reopenCertificate, correctCertificate, getCertificateHistory } from '../utils/storage';

export function CertificateHistoryButton({ certificateId }) {
    const [history, setHistory] = useState(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const open = async () => {
        setBusy(true); setError('');
        try { setHistory(await getCertificateHistory(certificateId)); }
        catch (err) { setError(err.message); }
        finally { setBusy(false); }
    };
    return <><button className="btn btn-ghost btn-sm" disabled={busy} onClick={open}>{busy ? 'Loading…' : 'Review history'}</button>
        {error && <span role="alert">{error}</span>}
        {history && <div className="modal-overlay"><section className="modal" role="dialog" aria-modal="true" aria-label="Review history" style={{ padding: 24, maxWidth: 640, maxHeight: '85vh', overflowY: 'auto' }}>
            <h2>Review history</h2>
            {history.length === 0 && <p>No review decisions yet.</p>}
            {history.map(event => <article key={event.id} style={{ marginBlock: 20 }}>
                <strong>{event.new_record?.correction_requested ? 'Reopened for correction' : event.new_status === 'pending' ? 'Corrected and resubmitted' : event.new_status}</strong>
                <p>{new Date(event.created_at).toLocaleString('en-IN')} · {event.old_points} → {event.new_points} points</p>
                <p>{event.notes}</p>
                {event.old_record?.activity_id !== event.new_record?.activity_id && <p>{event.old_record?.activity_snapshot?.name} → {event.new_record?.activity_snapshot?.name}</p>}
            </article>)}
            <button className="btn btn-outline" onClick={() => setHistory(null)}>Close</button>
        </section></div>}
    </>;
}

export function CertificateCorrectionDialog({ certificate, mode, onClose, onSaved }) {
    const [reason, setReason] = useState('');
    const [activityId, setActivityId] = useState(certificate.activity_id);
    const [levelSelected, setLevel] = useState(certificate.level_selected || '');
    const [hours, setHours] = useState(certificate.hours || '');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const reopening = mode === 'reopen';
    const activity = ACTIVITIES[activityId];
    const submit = async event => {
        event.preventDefault(); setBusy(true); setError('');
        try {
            if (reopening) await reopenCertificate(certificate.id, reason);
            else await correctCertificate(certificate.id, { activityId, levelSelected, hours });
            await onSaved(); onClose();
        } catch (err) { setError(err.message); }
        finally { setBusy(false); }
    };
    return <div className="modal-overlay"><form className="modal" role="dialog" aria-modal="true" aria-labelledby="correction-title" onSubmit={submit} style={{ padding: 24, maxWidth: 600, maxHeight: '85vh', overflowY: 'auto' }}>
        <h2 id="correction-title">{reopening ? 'Reopen for correction' : 'Correct category'}</h2>
        <p>{certificate.event_name}</p>
        {reopening ? <><p>Awarded points will be removed immediately. The student must correct the category and submit it for review again. The document and review history are kept.</p>
            <label className="form-label" htmlFor="correction-reason">What needs correcting?</label>
            <textarea id="correction-reason" className="input" required maxLength={2000} value={reason} onChange={e => setReason(e.target.value)} />
        </> : <>
            <p>{certificate.notes}</p><p>Your existing document will be used. Points count only after your advisor approves again.</p>
            <label className="form-label" htmlFor="correction-activity">Activity category</label>
            <select id="correction-activity" className="input" value={activityId} onChange={e => { setActivityId(e.target.value); setLevel(''); setHours(''); }} required>
                {Object.values(ACTIVITIES).map(a => <option key={a.id} value={a.id}>Group {a.group} · {a.name}</option>)}
            </select>
            {['level','choice'].includes(activity?.type) && <><label className="form-label" htmlFor="correction-level">Points option</label><select id="correction-level" className="input" required value={levelSelected} onChange={e => setLevel(e.target.value)}><option value="">Choose an option</option>{activity.levels.map(level => <option key={level.label} value={level.label}>{level.label}</option>)}</select></>}
            {activity?.type === 'hours' && <><label className="form-label" htmlFor="correction-hours">Completed hours</label><input id="correction-hours" className="input" type="number" min="1" step="1" required value={hours} onChange={e => setHours(e.target.value)} /></>}
            <p>Estimated points: {calculatePoints(activityId, levelSelected, hours)} · pending review</p>
        </>}
        {error && <p role="alert" className="alert alert-danger">{error}</p>}
        <div style={{ display: 'flex', gap: 12, marginTop: 24 }}><button type="button" className="btn btn-outline" disabled={busy} onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : reopening ? 'Reopen for correction' : 'Resubmit for review'}</button></div>
    </form></div>;
}
