# libtorrent: "seed <dir> <torrent_out> <port>" o "get <torrent> <dir> <port_del_otro>"
import libtorrent as lt, os, sys, time
mode = sys.argv[1]
ses = lt.session({'listen_interfaces': '127.0.0.1:0', 'enable_dht': False, 'enable_lsd': False, 'enable_upnp': False, 'enable_natpmp': False, 'allow_multiple_connections_per_ip': True})
if mode == 'seed':
    path, out = sys.argv[2], sys.argv[3]
    fs = lt.file_storage(); lt.add_files(fs, path)
    ct = lt.create_torrent(fs, 65536, lt.create_torrent.v1_only)
    lt.set_piece_hashes(ct, os.path.dirname(path))
    open(out, 'wb').write(lt.bencode(ct.generate()))
    h = ses.add_torrent({'ti': lt.torrent_info(out), 'save_path': os.path.dirname(path)})
    time.sleep(0.5); print(ses.listen_port(), flush=True)
    time.sleep(60)
else:
    h = ses.add_torrent({'ti': lt.torrent_info(sys.argv[2]), 'save_path': sys.argv[3]})
    h.connect_peer(('127.0.0.1', int(sys.argv[4])))
    for _ in range(300):
        if h.status().is_seeding: print('OK', flush=True); break
        time.sleep(0.1)
    else: print('TIMEOUT', h.status().progress)
