-- One invocation sees one published generation and one request time.
local meta = KEYS[1]
local generation = redis.call('HGET', meta, 'generation')
local now, elapsed = tonumber(ARGV[1]), tonumber(ARGV[2])
local certified = tonumber(redis.call('HGET', meta, 'certified') or '0')
if generation ~= ARGV[4] or certified == 0 or now - certified > 1000 or certified > now then return nil end
if redis.call('HGET',meta,'server') ~= redis.call('INFO','server'):match('run_id:([^%s]+)') then return nil end
-- Decimal strings keep the full precision of the MySQL BIGINT cursor.
local seq, floor = redis.call('HGET',meta,'seq'), ARGV[5]
if not seq or #seq < #floor or (#seq == #floor and seq < floor) then return nil end
local prefix = meta .. ':' .. generation
local active, idle, profiles, deadlines = prefix..':active', prefix..':idle', prefix..':profiles', prefix..':deadlines'
local count = tonumber(redis.call('HGET', meta, 'count'))
if redis.call('HLEN', profiles) ~= count or redis.call('ZCARD', active) + redis.call('ZCARD', idle) ~= count
    or redis.call('ZCARD', active) ~= redis.call('ZCARD', deadlines)
    or redis.call('ZCOUNT', deadlines, '-inf', elapsed) > 0 then return nil end

local function entry(id, score)
    local profile = redis.call('HGET', profiles, id)
    if not profile then error('missing ranking profile') end
    local higher = redis.call('ZCOUNT', active, '('..(score-elapsed), '+inf')
                 + redis.call('ZCOUNT', idle, '('..score, '+inf')
    return {member=id, score=score, rank=higher+1, profile=cjson.decode(profile)}
end

local candidates = {}
local function collect(key, offset)
    local values = redis.call('ZREVRANGE', key, 0, 99, 'WITHSCORES')
    for i=1,#values,2 do
        table.insert(candidates, {id=values[i], score=tonumber(values[i+1])+offset})
    end
end
collect(active, elapsed)
collect(idle, 0)
table.sort(candidates, function(a,b)
    if a.score == b.score then return a.id > b.id end
    return a.score > b.score
end)
local id = ARGV[3]
local own = redis.call('ZSCORE', idle, id)
if not own then
    own = redis.call('ZSCORE', active, id)
    if not own then return nil end
    own = tonumber(own) + elapsed
end
local top = {}
for i=1,math.min(100,#candidates) do
    table.insert(top, entry(candidates[i].id,candidates[i].score))
end
return cjson.encode({top=top,own=entry(id,tonumber(own))})
