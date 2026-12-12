alter table public.certificates add column if not exists correction_requested boolean not null default false;
alter table public.certificates add column if not exists correction_actor_id uuid references public.users(id) on delete set null;
alter table public.certificate_review_events add column if not exists old_record jsonb;
alter table public.certificate_review_events add column if not exists new_record jsonb;
CREATE OR REPLACE FUNCTION public.apms_validate_certificate()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  student public.users;
  reviewer public.users;
begin
  if tg_op = 'INSERT' then
    select * into student from public.users where id = new.student_id;
    if student.role <> 'student' or student.account_status <> 'approved' then
      raise exception 'Only approved students can submit activity documents.';
    end if;
    if new.status <> 'pending' then raise exception 'New submissions must await review.'; end if;
    if new.activity_date > (now() at time zone 'Asia/Kolkata')::date then raise exception 'The activity date cannot be in the future.'; end if;
    if new.academic_year is null then raise exception 'An academic year is required for a new submission.'; end if;
  else
    if new.reviewed_by is null and old.reviewed_by is not null
      and (to_jsonb(new) - 'reviewed_by') = (to_jsonb(old) - 'reviewed_by') then
      return new;
    end if;
    if new.correction_actor_id is null and old.correction_actor_id is not null
      and (to_jsonb(new) - 'correction_actor_id') = (to_jsonb(old) - 'correction_actor_id') then return new; end if;
    if not old.correction_requested and new.correction_requested then
      if old.status not in ('approved','rejected') or new.status <> 'rejected' or new.points_awarded <> 0
        or length(trim(coalesce(new.notes,''))) = 0
        or (to_jsonb(new) - array['status','points_awarded','notes','reviewed_by','reviewed_at','correction_requested','correction_actor_id'])
           is distinct from (to_jsonb(old) - array['status','points_awarded','notes','reviewed_by','reviewed_at','correction_requested','correction_actor_id']) then
        raise exception 'Invalid correction request.';
      end if;
      select * into reviewer from public.users where id = new.correction_actor_id;
      select * into student from public.users where id = old.student_id;
      if reviewer.role <> 'faculty' or reviewer.id is null or reviewer.account_status <> 'approved'
        or student.account_status <> 'approved' or reviewer.department_id is distinct from student.department_id
        or student.batch_year is null or not (student.batch_year = any(reviewer.evaluation_batches)) then
        raise exception 'Only the assigned faculty advisor can reopen this certificate.';
      end if;
      new.reviewed_by := reviewer.id;
      new.reviewed_at := now();
      return new;
    elsif old.correction_requested then
      if not new.correction_requested and new.status = 'pending' and new.correction_actor_id = old.student_id
        and new.reviewed_by is null and new.reviewed_at is null
        and (to_jsonb(new) - array['activity_id','activity_snapshot','catalog_version','level_selected','hours','status','points_awarded','notes','reviewed_by','reviewed_at','correction_requested','correction_actor_id'])
          is not distinct from (to_jsonb(old) - array['activity_id','activity_snapshot','catalog_version','level_selected','hours','status','points_awarded','notes','reviewed_by','reviewed_at','correction_requested','correction_actor_id']) then
        select * into student from public.users where id = old.student_id;
        if student.account_status <> 'approved' then raise exception 'Student account is not approved.'; end if;
      else
        raise exception 'The student must correct and resubmit this certificate before review.';
      end if;
    else
      if new.correction_actor_id is distinct from old.correction_actor_id then raise exception 'Invalid correction actor.'; end if;
    if old.status <> 'pending' then raise exception 'A completed review cannot be overwritten.'; end if;
    if new.student_id <> old.student_id or new.activity_id <> old.activity_id
      or new.activity_snapshot is distinct from old.activity_snapshot
      or new.catalog_version <> old.catalog_version or new.file_url <> old.file_url
      or new.event_name <> old.event_name or new.activity_date <> old.activity_date
      or new.academic_year is distinct from old.academic_year
      or new.level_selected is distinct from old.level_selected or new.hours is distinct from old.hours then
      raise exception 'Submitted activity evidence is immutable.';
    end if;
    if new.status not in ('approved', 'rejected') then raise exception 'Choose an approval or rejection decision.'; end if;
    select * into reviewer from public.users where id = new.reviewed_by;
    select * into student from public.users where id = new.student_id;
    if reviewer.id is null or reviewer.account_status <> 'approved' or reviewer.role <> 'faculty' then
      raise exception 'An approved faculty advisor must review the submission.';
    end if;
    if student.account_status <> 'approved' or reviewer.department_id is distinct from student.department_id
      or student.batch_year is null or not (student.batch_year = any(reviewer.evaluation_batches)) then
      raise exception 'Faculty may only review approved students in their assigned batches.';
    end if;
    if new.points_awarded <> old.points_awarded and length(trim(coalesce(new.notes, ''))) = 0 then
      raise exception 'Point adjustments require an explanation.';
    end if;
    new.reviewed_at := now();
    end if;
  end if;
  if new.activity_snapshot ->> 'id' is distinct from new.activity_id
    or coalesce((new.activity_snapshot ->> 'group')::integer, 0) not between 1 and 3
    or coalesce((new.activity_snapshot ->> 'maxPoints')::integer, 0) not between 1 and 40
    or new.points_awarded > (new.activity_snapshot ->> 'maxPoints')::integer then
    raise exception 'The award does not match the saved activity catalog.';
  end if;
  return new;
end;
$function$;

create or replace function public.apms_audit_certificate() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.reviewed_by is null and old.reviewed_by is not null
    and (to_jsonb(new) - 'reviewed_by') = (to_jsonb(old) - 'reviewed_by') then return new; end if;
  if new.correction_actor_id is null and old.correction_actor_id is not null
    and (to_jsonb(new) - 'correction_actor_id') = (to_jsonb(old) - 'correction_actor_id') then return new; end if;
  insert into public.certificate_review_events(certificate_id,actor_id,old_status,new_status,old_points,new_points,notes,old_record,new_record)
  values(new.id,case when new.correction_requested is distinct from old.correction_requested then new.correction_actor_id else new.reviewed_by end,
    old.status,new.status,old.points_awarded,new.points_awarded,new.notes,to_jsonb(old),to_jsonb(new));
  return new;
end; $$;
