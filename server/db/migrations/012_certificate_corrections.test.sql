begin;
do $$
declare sid uuid; fid uuid; cid uuid; n integer; bad boolean := false;
begin
 select s.id,f.id into sid,fid from public.users s join public.users f on f.department_id=s.department_id and s.batch_year=any(f.evaluation_batches)
 where s.role='student' and f.role='faculty' and s.account_status='approved' and f.account_status='approved' limit 1;
 if sid is null then raise exception 'No test pair'; end if;
 insert into public.certificates(student_id,activity_id,catalog_version,activity_snapshot,status,points_awarded,event_name,activity_date,academic_year,file_url,file_name,file_mime_type,file_size_bytes)
 values(sid,'1.10','test','{"id":"1.10","group":1,"name":"Test tree","maxPoints":5}'::jsonb,'pending',5,'Correction test',current_date-1,'2026-27','qa/'||gen_random_uuid()||'.pdf','test.pdf','application/pdf',100) returning id into cid;
 update public.certificates set status='approved',reviewed_by=fid,notes='Initial approval' where id=cid;
 begin
   update public.certificates set status='rejected',correction_requested=true,correction_actor_id=sid,reviewed_by=fid,points_awarded=0,notes='Unauthorized' where id=cid;
 exception when others then bad:=true;
 end;
 if not bad then raise exception 'Unauthorized reopen accepted'; end if;
 update public.certificates set status='rejected',correction_requested=true,correction_actor_id=fid,reviewed_by=fid,points_awarded=0,notes='Wrong category' where id=cid;
 if (select points_awarded from public.certificates where id=cid) <> 0 then raise exception 'Points retained'; end if;
 bad:=false;
 begin
   update public.certificates set status='approved',reviewed_by=fid,points_awarded=5 where id=cid;
 exception when others then bad:=true;
 end;
 if not bad then raise exception 'Review before correction accepted'; end if;
 update public.certificates set activity_id='1.8',activity_snapshot='{"id":"1.8","group":1,"name":"Test donation","maxPoints":10}'::jsonb,
 status='pending',correction_requested=false,correction_actor_id=sid,reviewed_by=null,reviewed_at=null,points_awarded=5,notes='Category corrected' where id=cid;
 if exists(select 1 from public.certificates where id=cid and status='approved') then raise exception 'Points counted before approval'; end if;
 update public.certificates set status='approved',reviewed_by=fid,notes='Corrected approval' where id=cid;
 select count(*) into n from public.certificate_review_events where certificate_id=cid;
 if n<>4 then raise exception 'Expected four history entries, got %',n; end if;
 if not exists(select 1 from public.certificate_review_events where certificate_id=cid and old_record->>'activity_id'='1.10' and new_record->>'activity_id'='1.8') then raise exception 'Category history missing'; end if;
end $$;
rollback;
select 'PASS: approve, forbid unauthorized reopen, reopen with zero points, block premature review, correct category, approve again, preserve four history events; test changes rolled back' as result;
