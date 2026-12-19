local key = KEYS[1]
local server = redis.call('INFO','server'):match('run_id:([^%s]+)')
local kind = redis.call('TYPE', key).ok
if kind ~= 'hash' then
    if kind ~= 'none' then redis.call('DEL', key) end
    return {'','-1','0','',server}
end
local fields = redis.call('HMGET', key, 'generation', 'seq', 'certified', 'server')
return {fields[1] or '', fields[2] or '-1', fields[3] or '0', fields[4] or '', server}
